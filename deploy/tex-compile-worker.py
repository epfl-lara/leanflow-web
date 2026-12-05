"""Compile an immutable, untrusted project inside the dedicated TeX container."""

import json
import base64
import gzip
import os
from dataclasses import dataclass
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zlib


MAX_SOURCE_BYTES = 128 * 1024 * 1024
MAX_ROOT_BYTES = 8 * 1024 * 1024
MAX_PDF_BYTES = 64 * 1024 * 1024
ARTIFACT_CHUNK_BYTES = 64 * 1024
MAX_TEXT_BYTES = 512 * 1024
MAX_SYNCTEX_BYTES = 1024 * 1024
MAX_SYNCTEX_INPUT_BYTES = 32 * 1024 * 1024
MAX_SYNCTEX_BOXES = 20000
MAX_LOG_BYTES = 256 * 1024
MAX_FILES = 4096
SOURCE = Path("/workspace")
OUTPUT = Path("/output")

SYNCTEX_BOX = re.compile(
    rb"([\(h])(\d{1,9}),(\d{1,9})(?:,\d{1,9})?:"
    rb"(-?\d{1,12}),(-?\d{1,12}):(-?\d{1,12}),(-?\d{1,12}),(-?\d{1,12})$"
)
SYNCTEX_POINT = re.compile(
    rb"x(\d{1,9}),(\d{1,9})(?:,\d{1,9})?:(-?\d{1,12}),(-?\d{1,12})$"
)


@dataclass
class SyncTexBox:
    tag: int
    line: int
    x: int
    y: int
    width: int
    height: int
    depth: int
    cursor: int
    has_children: bool = False


def regular_file(path, limit, size_error="A build file exceeds its size limit."):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("A build file is not a regular file.")
        if info.st_size > limit:
            raise ValueError(size_error)
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def copy_sources(destination):
    total = 0
    count = 0
    for directory, directories, files in os.walk(SOURCE, followlinks=False):
        current = Path(directory)
        for name in directories + files:
            entry = current / name
            if entry.is_symlink():
                raise ValueError("LaTeX project files cannot contain symbolic links.")
        directories[:] = [
            name
            for name in directories
            if name not in {".git", ".lake", "node_modules", ".lemex", ".codex"}
        ]
        relative = current.relative_to(SOURCE)
        if len(relative.parts) > 64:
            raise ValueError("The LaTeX project contains too many nested folders.")
        target = destination / relative
        target.mkdir(parents=True, exist_ok=True)
        for name in files:
            count += 1
            if count > MAX_FILES:
                raise ValueError("LaTeX projects must contain at most 4,096 files.")
            if name == ".env" or name.startswith(".env."):
                raise ValueError("Private configuration cannot be compiled.")
            size_error = "LaTeX project sources must total at most 128 MiB."
            with regular_file(
                current / name, MAX_SOURCE_BYTES - total, size_error
            ) as stream:
                with (target / name).open("xb") as copied:
                    while data := stream.read(64 * 1024):
                        total += len(data)
                        if total > MAX_SOURCE_BYTES:
                            raise ValueError(size_error)
                        copied.write(data)


def compiler_environment(home):
    # Do not inherit arbitrary TEXINPUTS, TEXMFCNF, Perl, Python, or provider
    # settings. The system configuration remains available; project-local
    # texmf.cnf and latexmkrc files cannot enable commands or relaxed I/O.
    home.mkdir(mode=0o700)
    return {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "TMPDIR": "/tmp",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "TEXMFCNF": "/etc/texmf/web2c:/usr/share/texlive/texmf-dist/web2c",
        "TEXMFHOME": str(home / "texmf"),
        "TEXMFCONFIG": str(home / "config"),
        "TEXMFVAR": str(home / "var"),
        "openin_any": "p",
        "openout_any": "p",
        "shell_escape": "f",
        "shell_escape_commands": "",
        "max_print_line": "10000",
    }


def capture(command, cwd, env, limit=MAX_LOG_BYTES, stream_output=False, tail=False):
    process = subprocess.Popen(
        command,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    captured = bytearray()
    truncated = False
    streamed = 0
    while data := process.stdout.read1(8192):
        if tail:
            captured.extend(data)
            if len(captured) > limit:
                del captured[:-limit]
                truncated = True
        else:
            remaining = max(0, limit - len(captured))
            captured.extend(data[:remaining])
            if len(data) > remaining:
                truncated = True
        streamed_chunk = data[: max(0, limit - streamed)]
        if stream_output and streamed_chunk:
            sys.stdout.buffer.write(streamed_chunk)
            sys.stdout.buffer.flush()
            streamed += len(streamed_chunk)
    process.stdout.close()
    code = process.wait()
    text = captured.decode("utf-8", errors="replace")
    if truncated:
        if tail:
            text = "[Earlier compiler output truncated.]\n" + text
        else:
            text += "\n[Output truncated to the build display limit.]\n"
    return code, text, truncated


def diagnostic_file(filename, work, cwd):
    candidate = (cwd / filename).resolve()
    try:
        return candidate.relative_to(work).as_posix()
    except ValueError:
        return None


def diagnostics_from(log, work, cwd, entry_file, root_file):
    result = []
    seen = set()
    for line in log.splitlines():
        entry = None
        match = re.match(
            r"^(.+\.(?:tex|sty|cls|bib|bst|tikz|pgf|ltx|bbl)):(\d+):\s*(.+)$", line
        )
        if match:
            filename = diagnostic_file(match[1], work, cwd)
            if filename == entry_file:
                filename = root_file
            entry = {
                "severity": "warning" if "warning" in match[3].lower() else "error",
                "message": match[3][:2000],
            }
            if filename:
                entry.update(file=filename, line=int(match[2]))
        elif line.startswith("!"):
            entry = {"severity": "error", "message": line.lstrip("! ")[:2000]}
        elif re.match(r"^(?:LaTeX|Package .+|Class .+) Warning:", line):
            entry = {"severity": "warning", "message": line[:2000]}
        if entry and entry["message"]:
            fingerprint = json.dumps(entry, sort_keys=True)
            if fingerprint not in seen:
                seen.add(fingerprint)
                result.append(entry)
        if len(result) >= 100:
            break
    return result


def final_log(path):
    try:
        with regular_file(path, 32 * 1024 * 1024) as stream:
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell() - MAX_LOG_BYTES))
            return stream.read(MAX_LOG_BYTES).decode("utf-8", errors="replace")
    except FileNotFoundError:
        return ""


def bibliography_diagnostics(log):
    result = []
    for line in log.splitlines():
        if re.search(
            r"(?:I couldn't open|I found no|Repeated entry|error message|Warning--)",
            line,
        ):
            result.append(
                {
                    "severity": "warning" if "Warning--" in line else "error",
                    "message": line[:2000],
                }
            )
        if len(result) >= 50:
            break
    return result


def write_output(name, content):
    # No compiler-produced paths become host output destinations. Create each
    # fixed artifact without following links, then publish it atomically.
    temporary = OUTPUT / ("." + name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        if isinstance(content, bytes):
            stream.write(content)
        else:
            shutil.copyfileobj(content, stream, ARTIFACT_CHUNK_BYTES)
    os.replace(temporary, OUTPUT / name)


def synctex_source(filename, work, cwd, entry_path, root_file, checked):
    try:
        name = filename.decode("utf-8")
        if any(ord(character) < 32 for character in name) or "\\" in name:
            return None
        candidate = Path(os.path.abspath(cwd / name))
        relative = (
            root_file
            if candidate == entry_path
            else candidate.relative_to(work).as_posix()
        )
    except (UnicodeDecodeError, ValueError):
        return None
    if (
        len(relative) > 1024
        or not relative.lower().endswith(".tex")
        or any(part.startswith(".") for part in relative.split("/"))
    ):
        return None
    if relative not in checked:
        # A compiler may create files in its scratch copy. Only the original,
        # read-only sources can be navigation destinations.
        try:
            with regular_file(SOURCE / relative, MAX_SOURCE_BYTES) as stream:
                checked[relative] = 1 + sum(
                    chunk.count(b"\n")
                    for chunk in iter(lambda: stream.read(65536), b"")
                )
        except (OSError, ValueError):
            checked[relative] = 0
    return relative if checked[relative] else None


def synctex_map(filename, work, cwd, entry_path, root_file, page_count):
    """Discard unknown records and retain bounded source boxes from pdfTeX SyncTeX v1."""
    checked = {}
    tags = {}
    paths = {}
    pages = {}
    headers = {}
    stack = []
    box_count = 0
    page = 0
    size = 0
    scale = None
    layout = None
    offset_x = offset_y = 0

    def add(tag, line, left, top, right, bottom):
        nonlocal box_count
        source = tags.get(tag)
        if not source or not 1 <= line <= checked[source] or scale is None:
            return
        x = max(0, round(left * scale + offset_x, 2))
        y = max(0, round(top * scale + offset_y, 2))
        w = round(right * scale + offset_x - x, 2)
        h = round(bottom * scale + offset_y - y, 2)
        if w < 0.5 or h < 0.5 or max(x + w, y + h) > 65536:
            return
        if h > 240 or layout is None:
            return
        key = (source, line, y, h)
        # Consecutive SyncTeX glyph runs usually share the same source line.
        # Join adjacent fragments, keeping genuinely separate columns apart.
        groups = layout.setdefault(key, [])
        if groups and groups[-1][0] <= x <= groups[-1][1] + 4:
            groups[-1][1] = max(groups[-1][1], x + w)
            return
        if box_count >= MAX_SYNCTEX_BOXES:
            raise ValueError("SyncTeX map exceeds its box limit.")
        groups.append([x, x + w])
        box_count += 1

    with regular_file(filename, MAX_SYNCTEX_INPUT_BYTES) as raw, gzip.GzipFile(
        fileobj=raw
    ) as stream:
        if stream.readline(4097) != b"SyncTeX Version:1\n":
            return None
        while row := stream.readline(4097):
            size += len(row)
            if size > MAX_SYNCTEX_INPUT_BYTES or len(row) > 4096:
                return None
            row = row.rstrip(b"\r\n")
            if row.startswith(b"Input:"):
                tag, _, name = row[6:].partition(b":")
                if tag.isdigit() and 0 < len(tag) <= 9:
                    tags[int(tag)] = synctex_source(
                        name, work, cwd, entry_path, root_file, checked
                    )
                continue
            if scale is None:
                if row == b"Content:":
                    if headers.get(b"Output") != b"pdf":
                        return None
                    unit = int(headers[b"Unit"])
                    magnification = int(headers[b"Magnification"])
                    if not (1 <= unit <= 65536 and 1 <= magnification <= 100000):
                        return None
                    # 65,536 scaled points per TeX point, 72.27 TeX points per
                    # inch, and 72 PDF points per inch (see SyncTeX parser).
                    factor = unit * 72 / (65536 * 72.27)
                    scale = factor * magnification / 1000
                    offset_x = int(headers[b"X Offset"]) * factor
                    offset_y = int(headers[b"Y Offset"]) * factor
                else:
                    key, _, value = row.partition(b":")
                    if len(value) <= 16:
                        headers[key] = value
                continue
            if row == b"Postamble:":
                break
            if row.startswith(b"{"):
                number = row[1:]
                page = int(number) if number.isdigit() and len(number) < 7 else 0
                layout = pages.setdefault(page, {}) if 1 <= page <= page_count else None
                stack.clear()
                continue
            if row.startswith(b"}"):
                page = 0
                layout = None
                stack.clear()
                continue
            if not page or layout is None:
                continue
            if match := SYNCTEX_BOX.fullmatch(row):
                tag, line, x, y, width, height, depth = map(int, match.groups()[1:])
                if match[1] == b"(":
                    if len(stack) >= 256:
                        return None
                    if stack:
                        stack[-1].has_children = True
                    stack.append(SyncTexBox(tag, line, x, y, width, height, depth, x))
                else:
                    add(tag, line, x, y - height, x + width, y + depth)
                    if stack:
                        stack[-1].cursor = x + width
                continue
            if row == b")" and stack:
                box = stack.pop()
                if not box.has_children:
                    add(
                        box.tag,
                        box.line,
                        box.x,
                        box.y - box.height,
                        box.x + box.width,
                        box.y + box.depth,
                    )
                if stack:
                    stack[-1].cursor = box.x + box.width
                continue
            if stack and (match := SYNCTEX_POINT.fullmatch(row)):
                tag, line, x, y = map(int, match.groups())
                box = stack[-1]
                if x > box.cursor and y == box.y:
                    add(tag, line, box.cursor, y - box.height, x, y + box.depth)
                box.cursor = x
                box.has_children = True

    result = {}
    for page, layout in pages.items():
        boxes = []
        for (source, line, y, height), groups in layout.items():
            index = paths.setdefault(source, len(paths))
            for x, right in groups:
                boxes.append([index, line, x, y, round(right - x, 2), height])
        if boxes:
            result[page] = boxes
    if not result:
        return None
    encoded = json.dumps(
        {"schema": 1, "paths": list(paths), "pages": result},
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return encoded if len(encoded) <= MAX_SYNCTEX_BYTES else None


def compile_project(root_file):
    if (
        len(root_file) > 1024
        or not root_file.lower().endswith(".tex")
        or root_file.startswith("/")
        or "\\" in root_file
        or re.search(r"[\x00-\x1f]", root_file)
        or any(part in {"", ".", ".."} for part in root_file.split("/"))
    ):
        raise ValueError("Choose a supported relative .tex main file.")
    with tempfile.TemporaryDirectory(prefix="leanflow-tex-", dir="/tmp") as temporary:
        stage = Path(temporary)
        work = stage / "source"
        copy_sources(work)
        root = work / root_file
        with regular_file(
            root, MAX_ROOT_BYTES, "The main TeX file must be at most 8 MiB."
        ) as stream:
            header = stream.read(16384).decode("utf-8-sig", errors="replace")
        requested = re.search(
            r"^\s*%\s*!\s*TeX\s+(?:TS-)?program\s*=\s*(\S+)",
            header,
            flags=re.IGNORECASE | re.MULTILINE,
        )
        if requested and requested[1].lower() != "pdflatex":
            raise ValueError(
                "This main file requests "
                + requested[1][:80]
                + "; this server currently supports pdfLaTeX only."
            )
        env = compiler_environment(stage / "home")
        cwd = root.parent
        # latexmk invokes engine commands through a shell. Compile the exact
        # main contents under a generated safe name in the same source folder,
        # so user-controlled filenames never become shell command fragments.
        with tempfile.NamedTemporaryFile(
            mode="wb", prefix="leanflow-root-", suffix=".tex", dir=cwd, delete=False
        ) as entry:
            with regular_file(root, MAX_ROOT_BYTES) as source:
                shutil.copyfileobj(source, entry, ARTIFACT_CHUNK_BYTES)
            entry_path = Path(entry.name)
        build = stage / "build"
        build.mkdir()
        # \include writes chapter aux files beneath the output directory.
        # Recreate only captured descendant directories, never parent paths.
        for directory in cwd.rglob("*"):
            if directory.is_dir():
                (build / directory.relative_to(cwd)).mkdir(parents=True, exist_ok=True)
        versions = {}
        for executable in ["latexmk", "pdflatex", "bibtex"]:
            version_command = [executable]
            if executable == "latexmk":
                version_command.append("-norc")
            version_command.append("--version")
            _, version, _ = capture(version_command, cwd, env, limit=4096)
            versions[executable] = (
                version.strip().splitlines()[0] if version.strip() else ""
            )
        command = [
            "latexmk",
            "-norc",
            "-pdf",
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-file-line-error",
            "-pdflatex=pdflatex -no-shell-escape -synctex=1 %O %S",
            "-e",
            "$max_repeat=5; $biber='false'; $makeindex='makeindex -o "
            + str(build / "document.ind")
            + " "
            + str(build / "document.idx")
            + "';",
            "-jobname=document",
            "-outdir=" + str(build),
            "./" + entry_path.name,
        ]
        code, log, log_truncated = capture(
            command, cwd, env, stream_output=True, tail=True
        )
        tex_log = final_log(build / "document.log")
        entries = diagnostics_from(
            tex_log or log,
            work,
            cwd,
            entry_path.relative_to(work).as_posix(),
            root_file,
        )
        entries.extend(bibliography_diagnostics(final_log(build / "document.blg")))
        if re.search(r"(?:rule ['\"]biber|Run number [^\n]*biber)", log, re.IGNORECASE):
            entries.append(
                {
                    "severity": "error",
                    "message": "Biber is unavailable. Use BibTeX for this document; other bibliography engines are not substituted.",
                }
            )
        if re.search(r"Not reading from[^\n]*\.\./", log):
            entries.append(
                {
                    "severity": "error",
                    "message": "Parent-directory inputs are not supported by this compiler. Put the main TeX file at the common project root and use paths below it.",
                }
            )
        pdf = build / "document.pdf"
        if pdf.exists() and pdf.stat().st_size > MAX_PDF_BYTES:
            raise ValueError(
                "The generated PDF exceeds 64 MiB. Reduce large figures or compile a chapter separately."
            )
        success = code == 0
        text_truncated = False
        text_available = False
        page_count = None
        if success:
            with regular_file(pdf, MAX_PDF_BYTES) as stream:
                if stream.read(5) != b"%PDF-":
                    raise ValueError("The compiler did not produce a valid PDF.")
                stream.seek(0)
                write_output("document.pdf", stream)
            _, pdf_info, _ = capture(["pdfinfo", str(pdf)], cwd, env, limit=16384)
            page_match = re.search(r"^Pages:\s+(\d+)\s*$", pdf_info, re.MULTILINE)
            if page_match:
                page_count = int(page_match[1])
                try:
                    navigation = synctex_map(
                        build / "document.synctex.gz",
                        work,
                        cwd,
                        entry_path,
                        root_file,
                        page_count,
                    )
                except (OSError, EOFError, KeyError, ValueError, zlib.error):
                    navigation = None
                if navigation:
                    write_output("synctex.json", navigation)
            text_code, text, text_truncated = capture(
                [
                    "pdftotext",
                    "-layout",
                    "-enc",
                    "UTF-8",
                    "-f",
                    "1",
                    "-l",
                    "200",
                    str(pdf),
                    "-",
                ],
                cwd,
                env,
                limit=MAX_TEXT_BYTES - 256,
            )
            if text_code:
                text = ""
                entries.append(
                    {
                        "severity": "warning",
                        "message": "PDF text extraction was unavailable.",
                    }
                )
            else:
                text_available = True
            if page_count is not None and page_count > 200:
                text_truncated = True
                text += "\n[PDF text limited to the first 200 pages.]\n"
            encoded_text = text.encode("utf-8")
            if len(encoded_text) > MAX_TEXT_BYTES:
                text_truncated = True
                encoded_text = (
                    encoded_text[:MAX_TEXT_BYTES]
                    .decode("utf-8", errors="ignore")
                    .encode("utf-8")
                )
            write_output("document.txt", encoded_text)
        elif not any(entry["severity"] == "error" for entry in entries):
            entries.append(
                {
                    "severity": "error",
                    "message": "LaTeX compilation failed. Read the build output for details.",
                }
            )
        return {
            "schema": 1,
            "engine": "pdflatex",
            "rootFile": root_file,
            "success": success,
            "diagnostics": entries,
            "log": log,
            "logTruncated": log_truncated,
            "versions": versions,
            "textTruncated": text_truncated,
            "textAvailable": text_available,
            "pageCount": page_count,
        }, code


def main():
    os.umask(0o077)
    root_file = sys.argv[1] if len(sys.argv) == 3 else ""
    token = sys.argv[2] if len(sys.argv) == 3 else ""
    if not re.fullmatch(r"[a-f0-9-]{36}", token):
        raise ValueError("Invalid artifact transfer token.")
    try:
        result, code = compile_project(root_file)
    except (OSError, ValueError) as error:
        message = str(error)[:2000]
        result = {
            "schema": 1,
            "engine": "pdflatex",
            "rootFile": root_file,
            "success": False,
            "diagnostics": [{"severity": "error", "message": message}],
            "log": message,
            "versions": {},
        }
        print(message, flush=True)
        code = 1
    record = json.dumps(result, ensure_ascii=False).encode("utf-8")
    if len(record) > 1024 * 1024:
        result["log"] = result["log"][-64000:]
        result["diagnostics"] = result["diagnostics"][:50]
        for diagnostic in result["diagnostics"]:
            diagnostic["message"] = diagnostic["message"][:1000]
        record = json.dumps(result, ensure_ascii=False).encode("utf-8")
    write_output("result.json", record)
    artifacts = {}
    print(flush=True)  # Compiler output may end in a partial line.
    for name, limit in [
        ("document.pdf", MAX_PDF_BYTES),
        ("document.txt", MAX_TEXT_BYTES),
        ("synctex.json", MAX_SYNCTEX_BYTES),
        ("result.json", 1024 * 1024),
    ]:
        try:
            with regular_file(OUTPUT / name, limit) as stream:
                size = 0
                while chunk := stream.read(ARTIFACT_CHUNK_BYTES):
                    size += len(chunk)
                    if size > limit:
                        raise ValueError("A build artifact exceeds its size limit.")
                    encoded = base64.b64encode(chunk).decode("ascii")
                    print(f"LEANFLOW_TEX_ARTIFACT_CHUNK:{token}:{name}:{encoded}")
                artifacts[name] = size
        except FileNotFoundError:
            pass
    print(
        "\nLEANFLOW_TEX_ARTIFACTS:"
        + token
        + ":"
        + json.dumps({"artifacts": artifacts}),
        flush=True,
    )
    return code


if __name__ == "__main__":
    sys.exit(main())

"""Bounded text extraction for local DOCX/EPUB uploads and optional PDF fallback."""
import io
import json
import posixpath
import re
import sys
import zipfile
from html.parser import HTMLParser
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET

MAX_BYTES = 96 * 1024 * 1024
MAX_CHARS = 6_000_000
MAX_SECTIONS = 20_000
sections = []
characters = 0
omitted = 0


def finish(**data):
    sys.stdout.buffer.write(json.dumps(data, ensure_ascii=False).encode("utf-8"))
    raise SystemExit()


def add(locator, text):
    global characters, omitted
    text = text.strip()
    if not text:
        omitted += 1
        return
    characters += len(text)
    if characters > MAX_CHARS or len(sections) >= MAX_SECTIONS:
        finish(error="large")
    sections.append([locator[:100], text])


def xml(data):
    if re.search(br"<!\s*(?:DOCTYPE|ENTITY)", data.replace(b"\x00", b""), re.I):
        finish(error="unsafe")
    return ET.fromstring(data)


def entry(base, ref):
    # Do not extract archives, follow links or fetch external resources.
    parsed = urlsplit(ref)
    name = unquote(parsed.path)
    result = posixpath.normpath(posixpath.join(posixpath.dirname(base), name))
    if (parsed.scheme or parsed.netloc or "\\" in name or "\x00" in name or
            result.startswith(("/", "../")) or result == ".."):
        finish(error="unsafe")
    return result


def tag(node):
    return node.tag.split("}")[-1]


def document(doc):
    heading, lines = "", []
    for p in xml(doc).iter():
        if tag(p) != "p":
            continue
        style, text = "", []
        for n in p.iter():
            key = tag(n)
            if key == "pStyle":
                style = next((v for k, v in n.attrib.items() if k.split("}")[-1] == "val"), "")
            if key == "t" and n.text:
                text.append(n.text)
            if key in ("tab", "br", "cr"):
                text.append(" ")
        value = "".join(text).strip()
        if not value:
            continue
        if re.match(r"^(?:heading|标题)\s*\d", style, re.I):
            if lines:
                add(heading, "\n".join(lines))
                lines = []
            heading = value
        lines.append(value)
    if lines:
        add(heading, "\n".join(lines))


class Reader(HTMLParser):
    skip = {"script", "style", "head", "nav", "svg", "noscript", "object", "iframe"}
    block = {"p", "div", "section", "li", "tr", "br", "h1", "h2", "h3", "blockquote", "hr"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.level = 0
        self.lines = []
        self.heading = []
        self.in_heading = False

    def handle_starttag(self, name, attrs):
        if name in self.skip:
            self.level += 1
        if not self.level and name in self.block:
            self.lines.append("\n")
            if name in ("h1", "h2", "h3") and not self.heading:
                self.in_heading = True

    def handle_endtag(self, name):
        if name in self.skip:
            self.level = max(0, self.level - 1)
        if name in self.block:
            self.lines.append("\n")
            self.in_heading = False

    def handle_data(self, data):
        if not self.level:
            self.lines.append(data)
            if self.in_heading:
                self.heading.append(data)


def epub(read):
    container = xml(read("META-INF/container.xml"))
    opf = entry("", next(n.attrib["full-path"] for n in container.iter() if tag(n) == "rootfile"))
    package = xml(read(opf))
    manifest = {n.attrib["id"]: n for n in package.iter() if tag(n) == "item" and "id" in n.attrib}
    seen = set()
    for index, ref in enumerate((n for n in package.iter() if tag(n) == "itemref"), 1):
        item = manifest[ref.attrib["idref"]].attrib
        if item.get("media-type") not in ("application/xhtml+xml", "text/html"):
            continue
        name = entry(opf, item["href"])
        if name in seen:
            continue
        seen.add(name)
        page = Reader()
        data = read(name)
        page.feed(data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"))
        page.close()
        heading = " ".join("".join(page.heading).split())
        add(("第 %d 节 " % index) + heading, "".join(page.lines))


def archive(buf, kind):
    with zipfile.ZipFile(buf) as z:
        entries = z.infolist()
        if (len(entries) > 10000 or sum(n.file_size for n in entries) > MAX_BYTES or
                len({n.filename for n in entries}) != len(entries)):
            finish(error="large")
        if any(n.flag_bits & 1 for n in entries):
            finish(error="locked")
        remaining = MAX_BYTES

        def read(name):
            nonlocal remaining
            size = z.getinfo(name).file_size
            if size > min(remaining, 32 * 1024 * 1024):
                finish(error="large")
            remaining -= size
            return z.read(name)

        if kind == "epub":
            epub(read)
        else:
            document(read("word/document.xml"))


def pdf(buf):
    try:
        from pypdf import PdfReader
    except ImportError:
        finish(error="decoder")
    reader = PdfReader(buf)
    if reader.is_encrypted and not reader.decrypt(""):
        finish(error="locked")
    if len(reader.pages) > 4000:
        finish(error="large")
    for number, page in enumerate(reader.pages, 1):
        add("第 %d 页" % number, page.extract_text() or "")


try:
    if sys.platform != "win32":
        import resource
        resource.setrlimit(resource.RLIMIT_CPU, (40, 45))
        if sys.platform.startswith("linux"):
            resource.setrlimit(resource.RLIMIT_AS, (768 * 1024 * 1024,) * 2)
    kind = sys.argv[1]
    data = io.BytesIO(sys.stdin.buffer.read())
    if kind == "pdf":
        pdf(data)
    else:
        archive(data, kind)
    finish(sections=sections, omitted=omitted)
except (MemoryError, OverflowError):
    finish(error="large")
except Exception:
    finish(error="invalid")

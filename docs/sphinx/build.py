import argparse
import re
from html import escape
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from sphinx.cmd.build import main as sphinx_build


PREVIEW = Path(__file__).resolve().parent
REPO = PREVIEW.parent.parent
CORE_DOCS = REPO / "agil/core/docs"
WIKI_SCREENS = REPO / "agil/websdk/demo/public/wiki/screens"
BUILD = PREVIEW / "build"
HANDBOOK_HEADING = re.compile(r"^## \[([a-z0-9-]+)\] ", re.MULTILINE)
LABELED_HEADING = re.compile(
    r"^(#{1,6}) \[([a-z0-9-]+)\] (.+)$", re.MULTILINE
)
LINK_OR_CODE = re.compile(
    r"^`{3}[^\n]*\n[\s\S]*?^`{3}[ \t]*$"
    r"|(`+)[^\n]*?\1"
    r"|(!?)\[([^\]\n]+)\]\((/(?!/)[^\s)]+)\)",
    re.MULTILINE,
)
HANDBOOK_PREVIEW = {"start", "architecture"}


def handbook_sections(handbook):
    headings = list(HANDBOOK_HEADING.finditer(handbook))
    ends = [heading.start() for heading in headings[1:]] + [len(handbook)]
    for heading, end in zip(headings, ends):
        if heading[1] in HANDBOOK_PREVIEW:
            yield heading[1], handbook[heading.start():end].removeprefix("#")


def wiki_label(url):
    path, _, fragment = url.partition("#")
    if path in {"/wiki/", "/wiki/index.html"} and fragment in HANDBOOK_PREVIEW:
        return fragment
    if path == "/wiki/setup.html":
        return fragment or "setup"


def render_markdown(markdown, source, core_url):
    def replace_link(match):
        image, label, url = match.group(2, 3, 4)
        if url is None:
            return match[0]
        if target_label := wiki_label(url):
            return f"{{ref}}`{label} <{target_label}>`"
        if url.startswith("/wiki/screens/"):
            filename = url.removeprefix("/wiki/screens/")
            if not re.fullmatch(r"agil-[a-z0-9-]+\.png", filename):
                raise ValueError(f"Unsupported Wiki diagram path: {url}")
            if image:
                copyfile(WIKI_SCREENS / filename, source / "screens" / filename)
                return f"![{label}](screens/{filename})"
            return f'<a href="_images/{filename}">{escape(label)}</a>'
        return f"{image}[{label}]({core_url}{url})"

    markdown = LABELED_HEADING.sub(r"(\2)=\n\1 \3", markdown)
    return LINK_OR_CODE.sub(replace_link, markdown)


def main():
    parser = argparse.ArgumentParser(description="Build the AgilFrame Wiki preview")
    parser.add_argument("--core-url", default="http://127.0.0.1:8787",
                        help="Core origin used for links outside the preview")
    args = parser.parse_args()
    core_url = args.core_url.rstrip("/")
    parsed_url = urlsplit(core_url)
    if (parsed_url.scheme not in {"http", "https"} or not parsed_url.hostname
            or parsed_url.username is not None or parsed_url.path
            or parsed_url.query or parsed_url.fragment):
        parser.error("--core-url must be an HTTP(S) origin without credentials or a path")

    handbook = (CORE_DOCS / "wiki-handbook.md").read_text(encoding="utf-8")
    sections = dict(handbook_sections(handbook))
    setup = (CORE_DOCS / "wiki-setup.md").read_text(encoding="utf-8")
    pages = {
        "quick-start": sections["start"],
        "architecture": sections["architecture"],
        "setup": "(setup)=\n" + setup,
    }

    with TemporaryDirectory(prefix="agilframe-wiki-") as directory:
        source = Path(directory)
        (source / "screens").mkdir()
        for filename in ("conf.py", "index.md"):
            copyfile(PREVIEW / filename, source / filename)
        for name, markdown in pages.items():
            (source / f"{name}.md").write_text(
                render_markdown(markdown, source, core_url), encoding="utf-8"
            )

        return sphinx_build([
            "-b", "html", "-E", "-W", "--keep-going",
            "-d", str(BUILD / "doctrees"), str(source), str(BUILD / "html"),
        ])


if __name__ == "__main__":
    raise SystemExit(main())
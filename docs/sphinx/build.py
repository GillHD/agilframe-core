import argparse
import re
from html import escape
from hashlib import sha256
import json
import posixpath
from pathlib import Path
from shutil import copyfile, copytree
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
    r"|(!?)\[([^\]\n]+)\]\(([^\s)]+)\)",
    re.MULTILINE,
)
PAGE_NAMES = {"start": "quick-start"}
HEADING_OR_FENCE = re.compile(r"^`{3}[^\n]*\n[\s\S]*?^`{3}[ \t]*$|^(#{2,6})(?= )", re.MULTILINE)


def handbook_sections(handbook):
    headings = list(HANDBOOK_HEADING.finditer(handbook))
    ends = [heading.start() for heading in headings[1:]] + [len(handbook)]
    for heading, end in zip(headings, ends):
        markdown = handbook[heading.start():end]
        yield heading[1], HEADING_OR_FENCE.sub(
            lambda match: match[0][1:] if match[1] else match[0], markdown
        )


def wiki_label(url, labels):
    path, _, fragment = url.partition("#")
    if path in {"", "/wiki/", "/wiki/index.html"} and fragment in labels:
        return fragment
    if path in {"/wiki/setup.html", "/wiki/b2b.html"} and (not fragment or fragment in labels):
        return fragment or path.rsplit("/", 1)[1].removesuffix(".html")


def render_markdown(markdown, source, core_url, labels, references, page, original):
    def replace_link(match):
        image, label, url = match.group(2, 3, 4)
        if url is None:
            return match[0]
        if target_label := wiki_label(url, labels):
            return f"{{ref}}`{label} <{target_label}>`"
        if url.startswith("/wiki/screens/"):
            filename = url.removeprefix("/wiki/screens/")
            if not re.fullmatch(r"agil-[a-z0-9-]+\.png", filename):
                raise ValueError(f"Unsupported Wiki diagram path: {url}")
            diagram = WIKI_SCREENS / filename
            digest = sha256(diagram.read_bytes()).hexdigest()[:12]
            asset = f"{diagram.stem}.{digest}{diagram.suffix}"
            copyfile(diagram, source / "screens" / filename)
            if image:
                copyfile(diagram, source / "screens" / asset)
                return f"![{label}](/screens/{asset})"
            image_href = posixpath.relpath(f"_images/{asset}", posixpath.dirname(page) or ".")
            return f'<a href="{image_href}">{escape(label)}</a>'
        parsed = urlsplit(url)
        if parsed.scheme or parsed.netloc:
            return match[0]
        if parsed.path.startswith("/docs/"):
            document = parsed.path.removeprefix("/docs/")
        elif original and parsed.path and not parsed.path.startswith("/"):
            document = posixpath.normpath(posixpath.join(posixpath.dirname(original), parsed.path))
        else:
            document = ""
        if not image and document in references:
            target = f"reference/{document.removesuffix('.md')}"
            target = posixpath.relpath(f"{target}.html", posixpath.dirname(page) or ".")
            suffix = f"#{parsed.fragment}" if parsed.fragment else ""
            link_text = escape(label.replace("`", ""))
            return f'<a href="{escape(target + suffix, quote=True)}">{link_text}</a>'
        if url.startswith("/"):
            if not core_url and not image:
                return f'<a href="{escape(url, quote=True)}">{escape(label)}</a>'
            return f"{image}[{label}]({core_url}{url})"
        if url.startswith("#") and not image:
            return f'<a href="{escape(url, quote=True)}">{escape(label)}</a>'
        if original and parsed.path and not parsed.path.startswith("/"):
            repo_path = posixpath.normpath(posixpath.join("agil/core/docs", posixpath.dirname(original), parsed.path))
            fragment = f"#{parsed.fragment}" if parsed.fragment else ""
            return f"{image}[{label}](https://github.com/GillHD/agilframe-core/blob/main/{repo_path}{fragment})"
        return match[0]

    # These examples use incomplete protocol messages, placeholders, or lexer
    # names that are not supplied by Pygments. Render their contents unchanged.
    markdown = re.sub(
        r"(?m)^```(?:cron|dns|dotenv|env|haproxy|html|http|json|jsonc|mermaid|proguard|sql|svelte|tsx)[ \t]*$",
        "```text",
        markdown,
    )
    markdown = LABELED_HEADING.sub(r"(\2)=\n\1 \3", markdown)
    return LINK_OR_CODE.sub(replace_link, markdown)


def main():
    parser = argparse.ArgumentParser(description="Build the AgilFrame Wiki with Sphinx and Read the Docs")
    parser.add_argument("--core-url", default="http://127.0.0.1:8787",
                        help="Core origin used for links outside the Wiki, or an empty string for same-origin links")
    parser.add_argument("--docs-dir", type=Path, default=CORE_DOCS,
                        help="Directory holding the three public Wiki Markdown sources")
    parser.add_argument("--output-dir", type=Path, default=BUILD / "html",
                        help="Directory for generated HTML")
    args = parser.parse_args()
    core_url = args.core_url.rstrip("/")
    parsed_url = urlsplit(core_url)
    if core_url and (parsed_url.scheme not in {"http", "https"} or not parsed_url.hostname
                     or parsed_url.username is not None or parsed_url.path
                     or parsed_url.query or parsed_url.fragment):
        parser.error("--core-url must be an HTTP(S) origin without credentials or a path")

    handbook = (args.docs_dir / "wiki-handbook.md").read_text(encoding="utf-8-sig")
    sections = dict(handbook_sections(handbook))
    pages = {PAGE_NAMES.get(label, label): markdown for label, markdown in sections.items()}
    for name in ("setup", "b2b"):
        markdown = (args.docs_dir / f"wiki-{name}.md").read_text(encoding="utf-8-sig")
        pages[name] = f"({name})=\n" + markdown
    split_sources = {"wiki-handbook.md", "wiki-setup.md", "wiki-b2b.md"}
    references = {
        file.relative_to(CORE_DOCS).as_posix()
        for file in CORE_DOCS.rglob("*.md")
        if file.relative_to(CORE_DOCS).as_posix() not in split_sources
    }
    reference_pages = {}
    for name in sorted(references):
        custom = args.docs_dir / name
        document = (custom if custom.is_file() else CORE_DOCS / name).read_text(encoding="utf-8-sig")
        reference_pages[f"reference/{name.removesuffix('.md')}"] = (name, document)
    sections = {
        "Развёртывание и эксплуатация": (
            "deployment", "devops/", "ha-", "ci", "node-", "operations", "storage", "scaling", "call-continuity"
        ),
        "API и интеграции": (
            "api", "contract", "flows", "routing", "realtime", "mcp", "provider", "integration", "custom-domains"
        ),
        "Доступ, безопасность и администрирование": (
            "security", "saas", "sso-", "roles", "dashboard", "editor", "liveness-", "face-"
        ),
        "Звонки, медиа и трансляции": (
            "media", "egress", "sip", "sfu", "p2p", "hls", "private-whep", "large-", "load-", "voice-",
            "whiteboard", "noise-", "ai-", "llm-", "in-call-", "stt-"
        ),
        "Встраивание, SDK и приложения": (
            "sdk", "custom-ui", "mobile", "webview", "android", "ios", "flutter", "capacitor", "electron",
            "embed", "frontend", "layout", "call-ui", "design-", "localization", "messenger"
        ),
    }
    grouped = {section: [] for section in (*sections, "Другие материалы")}
    for page, (name, _) in reference_pages.items():
        category = next((title for title, prefixes in sections.items() if name.startswith(prefixes)), "Другие материалы")
        grouped[category].append(page.removeprefix("reference/"))
    catalog = ["# Справочник", "", "Руководства по эксплуатации, API, интеграциям и приложениям.", ""]
    for category, entries in grouped.items():
        if entries:
            catalog.extend(["```{toctree}", f":caption: {category}", ":maxdepth: 1", "", *entries, "```", ""])
    landing_pages = [*pages, "reference/index"]
    labels = {label: page for page, markdown in pages.items()
              for _, label, _ in LABELED_HEADING.findall(markdown)}
    args.output_dir = args.output_dir.resolve()

    with TemporaryDirectory(prefix="agilframe-wiki-") as directory:
        source = Path(directory)
        (source / "screens").mkdir()
        for directory in ("_static", "_templates"):
            copytree(PREVIEW / directory, source / directory)
        copyfile(PREVIEW / "conf.py", source / "conf.py")
        index = (PREVIEW / "index.md").read_text(encoding="utf-8")
        (source / "index.md").write_text(
            index.replace("{{pages}}", "\n".join(landing_pages)), encoding="utf-8"
        )
        routes = json.dumps({label: f"{page}.html" for label, page in labels.items()})
        (source / "_static" / "legacy-wiki.js").write_text(
            'if (["", "index.html"].includes(location.pathname.split("/").pop())) {\n'
            '  const id = location.hash.slice(1);\n'
            f'  const pages = {routes};\n'
            '  if (Object.hasOwn(pages, id) && !["setup.html", "b2b.html"].includes(pages[id])) {\n'
            '    location.replace(pages[id] + location.search + location.hash);\n'
            '  }\n'
            '}\n', encoding="utf-8"
        )
        for name, markdown in pages.items():
            (source / f"{name}.md").write_text(
                render_markdown(markdown, source, core_url, labels, references, name, None), encoding="utf-8"
            )
        (source / "reference").mkdir()
        (source / "reference/index.md").write_text("\n".join(catalog), encoding="utf-8")
        for page, (name, markdown) in reference_pages.items():
            destination = source / f"{page}.md"
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(
                render_markdown(markdown, source, core_url, labels, references, page, name), encoding="utf-8"
            )

        status = sphinx_build([
            "-b", "html", "-E", "-W", "--keep-going",
            "-d", str(source / "doctrees"), str(source), str(args.output_dir),
        ])
        if status == 0:
            for directory in ("screens", "_images"):
                destination = args.output_dir / directory
                destination.mkdir(exist_ok=True)
                for diagram in (source / "screens").glob("*.png"):
                    if re.fullmatch(r"agil-[a-z0-9-]+\.png", diagram.name):
                        copyfile(diagram, destination / diagram.name)
        return status


if __name__ == "__main__":
    raise SystemExit(main())

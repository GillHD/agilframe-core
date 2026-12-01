from hashlib import sha256
from pathlib import Path

project = "AgilFrame"
language = "ru"
extensions = ["myst_parser"]
html_theme = "sphinx_rtd_theme"
html_copy_source = False
html_show_sourcelink = False
html_static_path = ["_static"]
html_js_files = ["legacy-wiki.js"]
html_theme_options = {"collapse_navigation": False, "navigation_depth": 3, "sticky_navigation": False}
myst_heading_anchors = 6
templates_path = ["_templates"]
html_css_files = ["wiki-navigation.css"]
html_context = {
    "wiki_sidebar_version": sha256((Path(__file__).parent / "_static/wiki-sidebar.js").read_bytes()).hexdigest()[:12],
}

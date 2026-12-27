#!/usr/bin/env python3
"""Generate a Ruby Homebrew Formula from release-chain staged artifacts."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import quote


def class_name(formula_name: str) -> str:
    parts = re.split(r"[^A-Za-z0-9]+", formula_name)
    return "".join(part.capitalize() for part in parts if part)


def ruby_str(value: str) -> str:
    return json.dumps(value)


def parse_sha256sums(path: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            raise ValueError(f"Malformed SHA256SUMS line: {raw_line}")
        digest, name = parts[0].lower(), parts[1].lstrip("*").strip()
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError(f"Invalid SHA-256 digest for {name}: {digest}")
        sums[name] = digest
    return sums


def generate_github_release_formula(env: dict[str, str]) -> str:
    files_dir = Path(env["FILES_DIRECTORY"])
    sums_file = files_dir / "SHA256SUMS"
    if not sums_file.is_file():
        raise FileNotFoundError(f"Missing SHA256SUMS in {files_dir}")
    sums = parse_sha256sums(sums_file)

    repo = env["GITHUB_REPOSITORY"]
    release = env["RELEASE"]
    version = env["VERSION"]
    prefix = env["FORMULA_ARCHIVE_PREFIX"]
    binary = env["FORMULA_BINARY"]
    base_url = f"https://github.com/{repo}/releases/download/{quote(release, safe='')}"

    # Match common archive naming conventions per OS/arch.
    targets = {
        "macos_arm": [
            f"{prefix}_{version}_darwin_arm64.tar.gz",
            f"{prefix}-{version}-aarch64-apple-darwin.tar.gz",
            f"{prefix}-macos-arm64.tar.gz",
            f"{prefix}-darwin-arm64.tar.gz",
        ],
        "macos_intel": [
            f"{prefix}_{version}_darwin_x86_64.tar.gz",
            f"{prefix}-{version}-x86_64-apple-darwin.tar.gz",
            f"{prefix}-macos-x86_64.tar.gz",
            f"{prefix}-darwin-x86_64.tar.gz",
        ],
        "linux_arm": [
            f"{prefix}_{version}_linux_arm64.tar.gz",
            f"{prefix}_{version}_linux_aarch64.tar.gz",
            f"{prefix}-{version}-aarch64-unknown-linux-gnu.tar.gz",
            f"{prefix}-linux-arm64.tar.gz",
            f"{prefix}-linux-aarch64.tar.gz",
        ],
        "linux_intel": [
            f"{prefix}_{version}_linux_x86_64.tar.gz",
            f"{prefix}_{version}_linux_amd64.tar.gz",
            f"{prefix}-{version}-x86_64-unknown-linux-gnu.tar.gz",
            f"{prefix}-linux-x86_64.tar.gz",
            f"{prefix}-linux-amd64.tar.gz",
        ],
    }

    found: dict[str, tuple[str, str]] = {}
    for key, candidates in targets.items():
        for name in candidates:
            if name in sums:
                found[key] = (name, sums[name])
                break

    if not found:
        raise ValueError(
            f"No matching macOS or Linux archives for prefix '{prefix}' found in {sums_file}: {sorted(sums)}"
        )

    lines = [
        f"class {class_name(env['FORMULA_NAME'])} < Formula",
        f"  desc {ruby_str(env['FORMULA_DESC'])}",
        f"  homepage {ruby_str(env['FORMULA_HOMEPAGE'])}",
        f"  version {ruby_str(version)}",
        f"  license {ruby_str(env['FORMULA_LICENSE'])}",
        "",
    ]

    if "macos_arm" in found or "macos_intel" in found:
        lines.append("  on_macos do")
        if "macos_arm" in found:
            name, digest = found["macos_arm"]
            lines += [
                "    if Hardware::CPU.arm?",
                f"      url {ruby_str(f'{base_url}/{name}')}",
                f"      sha256 {ruby_str(digest)}",
                "    end",
            ]
        if "macos_intel" in found:
            name, digest = found["macos_intel"]
            lines += [
                "    if Hardware::CPU.intel?",
                f"      url {ruby_str(f'{base_url}/{name}')}",
                f"      sha256 {ruby_str(digest)}",
                "    end",
            ]
        lines.append("  end")
        lines.append("")

    if "linux_arm" in found or "linux_intel" in found:
        lines.append("  on_linux do")
        if "linux_arm" in found:
            name, digest = found["linux_arm"]
            lines += [
                "    if Hardware::CPU.arm?",
                f"      url {ruby_str(f'{base_url}/{name}')}",
                f"      sha256 {ruby_str(digest)}",
                "    end",
            ]
        if "linux_intel" in found:
            name, digest = found["linux_intel"]
            lines += [
                "    if Hardware::CPU.intel?",
                f"      url {ruby_str(f'{base_url}/{name}')}",
                f"      sha256 {ruby_str(digest)}",
                "    end",
            ]
        lines.append("  end")
        lines.append("")

    lines += [
        "  def install",
        f"    bin.install {ruby_str(binary)}",
        "  end",
        "",
        "  test do",
        f"    system {ruby_str(env['FORMULA_TEST_COMMAND'])}",
        "  end",
        "end",
        "",
    ]
    return "\n".join(lines)


def generate_npm_formula(env: dict[str, str]) -> str:
    npm_dir = Path(env["NPM_DIRECTORY"])
    manifest_file = npm_dir / "intentional-release-npm.json"
    if not manifest_file.is_file():
        raise FileNotFoundError(f"Missing intentional-release-npm.json in {npm_dir}")
    data = json.loads(manifest_file.read_text(encoding="utf-8"))
    packages = data if isinstance(data, list) else data.get("packages", [])
    pkg_name = env["FORMULA_NPM_PACKAGE"]
    entry = next((item for item in packages if item.get("name") == pkg_name), None)
    if entry is None:
        raise ValueError(f"Package {pkg_name} not found in {manifest_file}")
    version = entry["version"]
    sha256 = entry["sha256"]
    unscoped = pkg_name.split("/")[-1]
    url = f"https://registry.npmjs.org/{pkg_name}/-/{unscoped}-{version}.tgz"
    lines = [
        f"class {class_name(env['FORMULA_NAME'])} < Formula",
        f"  desc {ruby_str(env['FORMULA_DESC'])}",
        f"  homepage {ruby_str(env['FORMULA_HOMEPAGE'])}",
        f"  url {ruby_str(url)}",
        f"  sha256 {ruby_str(sha256)}",
        f"  license {ruby_str(env['FORMULA_LICENSE'])}",
        "",
        '  depends_on "node"',
        "",
        "  def install",
        '    system "npm", "install", *std_npm_args',
        '    bin.install_symlink Dir["#{libexec}/bin/*"]',
        "  end",
        "",
        "  test do",
        f"    system {ruby_str(env['FORMULA_TEST_COMMAND'])}",
        "  end",
        "end",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    env = dict(os.environ)
    source = env.get("FORMULA_SOURCE", "github-release")
    if source == "github-release":
        content = generate_github_release_formula(env)
    elif source == "npm":
        content = generate_npm_formula(env)
    else:
        raise ValueError(f"Unsupported FORMULA_SOURCE: {source}")
    out_path = Path(env["OUTPUT"])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(content, encoding="utf-8")
    print(f"Wrote Homebrew formula to {out_path}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"::error::{exc}", file=sys.stderr)
        raise SystemExit(1)

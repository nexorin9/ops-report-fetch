#!/usr/bin/env python3
"""把真实命令输出渲染成 PNG 截图（docs/screenshots/）。

不是设计稿、不是事后效果图：输入是 node src/cli/main.ts 实跑时逐字重定向的 stdout/stderr。
本脚本只做「文本 → 像素」的忠实转写：浅底终端、等宽字体、ASCII 标记按语义令牌上色。
字体：ASCII 用 Menlo，CJK 用 Hiragino Sans GB（院内常见中文字体回退栈）。
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ASCII_FONT = "/System/Library/Fonts/Menlo.ttc"
CJK_FONT = "/System/Library/Fonts/Hiragino Sans GB.ttc"

# 浅底终端（对齐 UI_BASELINE：医院浅底、令牌化语义色）
BG = (250, 251, 252)
SURFACE = (255, 255, 255)
BORDER = (208, 214, 220)
TEXT = (26, 31, 36)
MUTED = (91, 102, 112)
SUCCESS = (6, 118, 71)
WARNING = (181, 71, 8)
DANGER = (180, 35, 24)
INFO = (23, 92, 211)
TITLE_BG = (227, 231, 234)

FONT_SIZE = 15
LINE_H = 21
PAD_X = 18
PAD_TOP = 16
PAD_BOTTOM = 18
TITLE_H = 34

_fa = ImageFont.truetype(ASCII_FONT, FONT_SIZE)
_fc = ImageFont.truetype(CJK_FONT, FONT_SIZE)


def is_cjk(ch: str) -> bool:
    return ord(ch) > 0x2E7F


def font_for(ch: str) -> ImageFont.FreeTypeFont:
    return _fc if is_cjk(ch) else _fa


def char_w(ch: str) -> int:
    return 15 if is_cjk(ch) else 9


def line_width(text: str) -> int:
    return sum(char_w(c) for c in text)


def color_of(text: str):
    """按 ASCII 标记与关键字给整行取主色；含义仍由文字承载，颜色只强化。"""
    stripped = text.lstrip()
    # 图例行同时含四种标记，按无色处理，避免被 [X] 误判为失败。
    if "含义由文字承载" in text:
        return MUTED
    if stripped.startswith(("[X]",)) or stripped.startswith("ERR_") or "ERR_" in stripped:
        return DANGER
    if stripped.startswith(("[!]",)) or "[DRY-RUN]" in text or "待确认队列" in text:
        return WARNING
    if stripped.startswith(("[OK]",)):
        return SUCCESS
    if "[SKIP]" in text or stripped.startswith("[SKIP]"):
        return MUTED
    if stripped.startswith(("批次", "取数阶段", "首条判定", "勾稽检查", "齐备度校验", "导出阶段", "运行摘要")):
        return INFO
    return TEXT


def render_line(draw: ImageDraw.ImageDraw, x: int, y: int, text: str, color) -> None:
    cx = x
    for ch in text:
        draw.text((cx, y), ch, font=font_for(ch), fill=color)
        cx += char_w(ch)


def render(src: Path, dst: Path, title: str) -> None:
    raw = src.read_text(encoding="utf-8")
    lines = raw.rstrip("\n").split("\n")
    width = max(line_width(line) for line in lines) + PAD_X * 2
    width = max(width, 560)
    height = TITLE_H + PAD_TOP + len(lines) * LINE_H + PAD_BOTTOM

    img = Image.new("RGB", (width, height), BG)
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, width, TITLE_H], fill=TITLE_BG)
    draw.rectangle([0, 0, width, height], outline=BORDER, width=1)
    # 窗口三个圆点（终端窗框，非数据）
    for i, dot in enumerate((DANGER, WARNING, SUCCESS)):
        draw.ellipse([12 + i * 20, 12, 22 + i * 20, 22], fill=dot)
    render_line(draw, 82, 9, title, TEXT)

    y = TITLE_H + PAD_TOP
    for line in lines:
        if line.strip() == "":
            y += LINE_H
            continue
        render_line(draw, PAD_X, y, line, color_of(line))
        y += LINE_H

    dst.parent.mkdir(parents=True, exist_ok=True)
    img.save(dst, "PNG")
    print(f"{dst.name}: {width}x{height}, {dst.stat().st_size} bytes")


def main() -> None:
    spec = [
        ("01-normal-run.png", "01-normal.txt", "opsfetch run --batch 2026-10 · 正常跑批（退出码 0）"),
        ("02-empty-batch.png", "02-empty.txt", "opsfetch run --batch 2026-10 · 空批次（退出码 3）"),
        ("03-partial-failure.png", "03-partial.txt", "opsfetch run --batch 2026-10 · 部分失败（退出码 2）"),
        ("04-total-failure.png", "04-total.txt", "opsfetch run --batch 2026-10 · 全失败（退出码 3）"),
        ("05-pending-confirm.png", "05-pending.txt", "opsfetch confirm --from-csv pending.csv · 待确认队列非空"),
    ]
    root = Path(__file__).resolve().parent.parent / "docs" / "screenshots"
    cap = Path("/tmp/shot-captures")
    for png, txt, title in spec:
        if not (cap / txt).exists():
            print(f"缺少捕获文件：{cap / txt}", file=sys.stderr)
            sys.exit(1)
        render(cap / txt, root / png, title)


if __name__ == "__main__":
    main()

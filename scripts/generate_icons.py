# -*- coding: utf-8 -*-
"""生成扩展所需的多尺寸 PNG 图标（仅使用 Python 标准库 struct、zlib、math）。"""

import math
import os
import struct
import zlib


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    """构造单个 PNG 数据块（包含长度、类型、内容与 CRC32 校验）。"""
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _encode_rgba_png(width: int, height: int, pixels: bytearray) -> bytes:
    """将 RGBA 字节缓冲编码为标准 32 位 PNG 文件字节流。"""
    signature = b"\x89PNG\r\n\x1a\n"
    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)

    # 每行前加 1 字节滤波器类型 0（None）
    raw_rows = bytearray()
    stride = width * 4
    for y in range(height):
        raw_rows.append(0)
        start = y * stride
        raw_rows.extend(pixels[start : start + stride])

    compressed = zlib.compress(bytes(raw_rows), level=9)
    return (
        signature
        + _png_chunk(b"IHDR", ihdr_data)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )


def _clamp(val: float, lo: float, hi: float) -> float:
    """将数值限制在指定闭区间内。"""
    return lo if val < lo else (hi if val > hi else val)


def _smoothstep(edge0: float, edge1: float, x: float) -> float:
    """平滑插值函数，用于抗锯齿边缘过渡。"""
    t = _clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _sd_rounded_box(px: float, py: float, bx: float, by: float, radius: float) -> float:
    """计算点到居中圆角矩形的有向距离（负值表示在内部）。"""
    qx = abs(px) - bx + radius
    qy = abs(py) - by + radius
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - radius


def _sd_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    """计算点到线段 AB 的最短欧氏距离。"""
    pax = px - ax
    pay = py - ay
    bax = bx - ax
    bay = by - ay
    denom = bax * bax + bay * bay
    h = 0.0 if denom == 0.0 else _clamp((pax * bax + pay * bay) / denom, 0.0, 1.0)
    return math.hypot(pax - bax * h, pay - bay * h)


def _lerp_color(c1, c2, t: float):
    """在两个 RGB 颜色之间线性插值。"""
    return (
        c1[0] + (c2[0] - c1[0]) * t,
        c1[1] + (c2[1] - c1[1]) * t,
        c1[2] + (c2[2] - c1[2]) * t,
    )


def _gradient_bg(nx: float, ny: float):
    """计算 Instagram 风格暖紫粉橙渐变背景色。"""
    # 使用左上（紫蓝）-> 中部（玫红）-> 左下/右下（暖橙黄）双段对角渐变
    t_diag = _clamp(0.55 * (1.0 - ny) + 0.45 * nx, 0.0, 1.0)
    amber = (253, 183, 62)
    magenta = (225, 48, 108)
    violet = (108, 60, 224)

    if t_diag < 0.52:
        r, g, b = _lerp_color(amber, magenta, t_diag / 0.52)
    else:
        r, g, b = _lerp_color(magenta, violet, (t_diag - 0.52) / 0.48)
    return r, g, b


def render_icon(size: int) -> bytes:
    """渲染指定边长的方形圆角渐变下载图标并输出 PNG 字节。"""
    pixels = bytearray(size * size * 4)
    # 抗锯齿宽度随像素尺寸自适应
    aa = 1.25 / size
    # 圆角矩形半宽与圆角半径（归一化坐标系 [-0.5, 0.5]）
    box_half = 0.44
    box_radius = 0.115

    # 白色下载图标的几何骨架参数（归一化坐标）
    shaft_stroke = 0.048
    tray_stroke = 0.044

    for y in range(size):
        ny = (y + 0.5) / size
        py = ny - 0.5
        for x in range(size):
            nx = (x + 0.5) / size
            px = nx - 0.5

            # 1. 圆角背景掩码
            dist_bg = _sd_rounded_box(px, py, box_half, box_half, box_radius)
            bg_alpha = 1.0 - _smoothstep(-aa, aa, dist_bg)
            if bg_alpha <= 0.001:
                continue

            br, bg, bb = _gradient_bg(nx, ny)

            # 2. 白色下载箭头（竖杆 + 左右斜翼）与底部托盘
            d_shaft = _sd_segment(px, py, 0.0, -0.22, 0.0, 0.10) - shaft_stroke
            d_left_wing = _sd_segment(px, py, -0.15, -0.03, 0.0, 0.12) - shaft_stroke
            d_right_wing = _sd_segment(px, py, 0.15, -0.03, 0.0, 0.12) - shaft_stroke

            # 底部托盘：左竖壁 + 底横线 + 右竖壁
            d_tray_l = _sd_segment(px, py, -0.22, 0.14, -0.22, 0.23) - tray_stroke
            d_tray_b = _sd_segment(px, py, -0.22, 0.23, 0.22, 0.23) - tray_stroke
            d_tray_r = _sd_segment(px, py, 0.22, 0.14, 0.22, 0.23) - tray_stroke

            d_fg = min(d_shaft, d_left_wing, d_right_wing, d_tray_l, d_tray_b, d_tray_r)
            fg_alpha = 1.0 - _smoothstep(-aa, aa, d_fg)

            # 3. 合成背景与白色前景
            r = br * (1.0 - fg_alpha) + 255.0 * fg_alpha
            g = bg * (1.0 - fg_alpha) + 255.0 * fg_alpha
            b = bb * (1.0 - fg_alpha) + 255.0 * fg_alpha

            idx = (y * size + x) * 4
            pixels[idx] = int(_clamp(round(r), 0, 255))
            pixels[idx + 1] = int(_clamp(round(g), 0, 255))
            pixels[idx + 2] = int(_clamp(round(b), 0, 255))
            pixels[idx + 3] = int(_clamp(round(bg_alpha * 255.0), 0, 255))

    return _encode_rgba_png(size, size, pixels)


def main() -> None:
    """生成 16/48/128 三种规格图标到 icons/ 目录。"""
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    icons_dir = os.path.join(base_dir, "icons")
    os.makedirs(icons_dir, exist_ok=True)

    for size in (16, 48, 128):
        out_path = os.path.join(icons_dir, f"icon_{size}.png")
        png_bytes = render_icon(size)
        with open(out_path, "wb") as f:
            f.write(png_bytes)
        print(f"已生成图标: {out_path} ({len(png_bytes)} bytes)")


if __name__ == "__main__":
    main()

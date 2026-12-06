# -*- coding: utf-8 -*-
"""调用 Node.js 生成包含中文 UTF-8 路径和多层目录的真实 ZIP 包，并用 Python zipfile.ZipFile 进行规范校验。"""

import os
import subprocess
import tempfile
import zipfile


NODE_SCRIPT = r"""
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const zipModuleUrl = pathToFileURL(process.argv[2]).href;
const outPath = process.argv[3];
const { ZipBuilder } = await import(zipModuleUrl);
const zip = new ZipBuilder();

const samples = [
  ['alice/2026-12-07_C8xAbCd_1.txt', '第一张图片测试数据 - hello'],
  ['中文目录/精选集/测试文件_2.bin', '包含中文UTF-8路径与多字节字符的数据🔥🚀'],
  ['empty_file.txt', '']
];

for (const [name, content] of samples) {
  zip.addFile(name, new TextEncoder().encode(content), new Date('2026-12-07T00:00:00Z'));
}

fs.writeFileSync(outPath, zip.buildUint8Array());
"""


def main() -> None:
    """执行跨语言 ZIP 生成与解压完整性校验。"""
    project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    zip_lib_path = os.path.join(project_root, "src", "lib", "zip.js")
    with tempfile.TemporaryDirectory() as tmpdir:
        mjs_path = os.path.join(tmpdir, "build_test_zip.mjs")
        zip_path = os.path.join(tmpdir, "output.zip")

        with open(mjs_path, "w", encoding="utf-8") as f:
            f.write(NODE_SCRIPT)

        proc = subprocess.run(
            ["node", mjs_path, zip_lib_path, zip_path],
            cwd=project_root,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"Node 生成 ZIP 失败: {proc.stderr or proc.stdout}")

        expected = {
            "alice/2026-12-07_C8xAbCd_1.txt": "第一张图片测试数据 - hello".encode("utf-8"),
            "中文目录/精选集/测试文件_2.bin": "包含中文UTF-8路径与多字节字符的数据🔥🚀".encode("utf-8"),
            "empty_file.txt": b"",
        }

        with zipfile.ZipFile(zip_path, "r") as zf:
            bad_file = zf.testzip()
            if bad_file is not None:
                raise AssertionError(f"ZIP CRC 校验失败，损坏文件: {bad_file}")

            names = set(zf.namelist())
            assert names == set(expected.keys()), f"文件名集合不一致: {names} != {set(expected.keys())}"

            for name, raw in expected.items():
                actual = zf.read(name)
                assert actual == raw, f"文件内容不一致: {name}"

        print("ZIP 跨语言规范校验通过：testzip() 为 None，UTF-8 文件名与字节内容 100% 一致。")


if __name__ == "__main__":
    main()

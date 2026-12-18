"""验证合并镜像的 SQLite 安装重试与依赖缓存边界，不访问网络。"""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


DOCKERFILE = Path(__file__).resolve().parents[2] / "combined.Dockerfile"


class SqlitePrebuildTest(unittest.TestCase):
    def setUp(self):
        self.source = DOCKERFILE.read_text()
        self.instruction = next(
            line for line in self.source.replace("\\\n", " ").splitlines()
            if line.startswith("RUN ") and "prebuild-install/bin.js" in line
        )
        self.command = re.sub(r"^RUN (?:--mount=\S+\s+)+", "", self.instruction)

    def run_install(self, failures):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "node_modules/better-sqlite3").mkdir(parents=True)
            binaries = root / "bin"
            binaries.mkdir()
            node = binaries / "node"
            node.write_text(
                '#!/bin/sh\n'
                'count=$(cat "$TEST_COUNT_FILE" 2>/dev/null || echo 0)\n'
                'count=$((count + 1))\n'
                'echo "$count" > "$TEST_COUNT_FILE"\n'
                '[ "$count" -gt "$TEST_FAILURES" ]\n'
            )
            node.chmod(0o755)
            pause = binaries / "sleep"
            pause.write_text("#!/bin/sh\nexit 0\n")
            pause.chmod(0o755)
            count = root / "attempts"
            result = subprocess.run(
                ["sh", "-ec", self.command], cwd=root, capture_output=True, text=True,
                env={**os.environ, "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
                     "TEST_COUNT_FILE": str(count), "TEST_FAILURES": str(failures)},
                timeout=5,
            )
            return result.returncode, int(count.read_text())

    def test_transient_failure_retries_until_success(self):
        self.assertEqual(self.run_install(2), (0, 3))

    def test_persistent_failure_stops_after_three_attempts(self):
        code, attempts = self.run_install(10)
        self.assertNotEqual(code, 0)
        self.assertEqual(attempts, 3)

    def test_cached_or_first_success_does_not_retry(self):
        self.assertEqual(self.run_install(0), (0, 1))

    def test_install_is_cached_before_application_sources(self):
        install = self.source.index("prebuild-install/bin.js")
        self.assertLess(self.source.index("pnpm install --frozen-lockfile --ignore-scripts"), install)
        self.assertLess(install, self.source.index("COPY . ."))
        self.assertIn("--verbose", self.instruction)


if __name__ == "__main__":
    unittest.main()

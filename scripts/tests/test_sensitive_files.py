import pathlib
import subprocess
import tempfile
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[2]

class SensitiveFilesTest(unittest.TestCase):
    def check_file(self, name, content, expected):
        with tempfile.TemporaryDirectory() as directory:
            cwd = pathlib.Path(directory)
            subprocess.run(["git", "init", "-q", directory], check=True)
            path = cwd / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            subprocess.run(["git", "add", "--", str(name)], cwd=cwd, check=True)
            result = subprocess.run(
                ["bash", str(ROOT / "scripts/check-sensitive-files.sh"), "--staged"],
                cwd=cwd,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

    def test_network_capture_blocked(self):
        self.check_file(pathlib.Path("diagnostic.pcapng"), b"capture", 1)

    def test_raw_network_results_blocked(self):
        self.check_file(pathlib.Path("docs/networking/results/report.json"), b"{}", 1)

    def test_sanitized_report_allowed(self):
        self.check_file(pathlib.Path("docs/networking/validation.md"), b"Three tests passed.", 0)

    def test_credential_file_blocked(self):
        self.check_file(pathlib.Path("credentials.json"), b"{}", 1)

    def test_environment_override_blocked(self):
        self.check_file(pathlib.Path("mobile/.env.production"), b"PORT=8000", 1)

    def test_local_provider_state_blocked(self):
        self.check_file(pathlib.Path("scratch/spotify/connect-web.json"), b"{}", 1)

    def test_binary_signing_file_blocked(self):
        self.check_file(pathlib.Path("mobile/signing.p12"), b"\x00\xff", 1)

    def test_only_existing_cast_fixture_key_allowed(self):
        fixture = pathlib.Path("src/connect/spotify/testdata/cast/device-key.pk8")
        path = pathlib.Path("plugins/spotify") / fixture
        # The Spotify plugin has a repository of its own, so the key may be nowhere in this one.
        if (ROOT / path).exists():
            self.check_file(path, (ROOT / path).read_bytes(), 0)
            self.check_file(pathlib.Path("elsewhere") / fixture, (ROOT / path).read_bytes(), 1)
        self.check_file(path, b"\x00\xff", 1)

    def test_recorded_catalog_file_blocked(self):
        self.check_file(pathlib.Path("bench/fixtures/sample.json.gz"), b"\x00\xff", 1)

    def test_secret_content_blocked(self):
        secret = ('{"password": "' + "x" * 32 + '"}').encode()
        self.check_file(pathlib.Path("report.json"), secret, 1)

    def test_single_quoted_secret_blocked(self):
        secret = ("password = '" + "x" * 32 + "'").encode()
        self.check_file(pathlib.Path("config.py"), secret, 1)

    def test_unquoted_secret_blocked(self):
        secret = ("password=" + "x" * 32).encode()
        self.check_file(pathlib.Path("config.txt"), secret, 1)

    def test_source_expression_allowed(self):
        self.check_file(
            pathlib.Path("config.rs"),
            b"refresh_token: refresh_token.to_owned(),",
            0,
        )


if __name__ == "__main__":
    unittest.main()

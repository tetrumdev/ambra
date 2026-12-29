import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("build_key", Path(__file__).parents[1] / "build-key.py")
build_key = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_key)

SOURCE = b"fn a() {\n}\n\n#[cfg(test)]\nmod tests {\n    fn t() {\n    }\n}\n\nfn b() {\n}\n"
without = build_key.without_tests
assert without(SOURCE) == without(SOURCE.replace(b"fn t", b"fn other").replace(b"\n", b"\r\n")), "a test changes nothing"
assert without(SOURCE) != without(SOURCE.replace(b"fn b", b"fn c")), "code after the tests still counts"
assert without(SOURCE) != without(SOURCE.replace(b"fn a", b"fn c"))
one = b"#[cfg(test)]\nfn helper() {\n}\n"
assert without(one) == one, "only whole test modules are left out"
for path in ("server/tests/install.rs", "server/src/api/tests.rs", "desktop/src/a.test.tsx", "docs/a.png", "README.md", ".github/workflows/test.yml"):
    assert build_key.IGNORED.search(path), path
for path in ("server/src/session.rs", "server/Cargo.lock", ".github/workflows/release.yml", "desktop/src/latests.rs", "desktop/src/test.ts"):
    assert not build_key.IGNORED.search(path), path

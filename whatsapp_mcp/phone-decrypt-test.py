"""Offline, synthetic crypto round-trip. Never use a real phone key or database."""
import pathlib
import sqlite3
import subprocess
import sys
import tempfile

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    source = root / "source.db"
    encrypted = root / "source.db.crypt15"
    output = root / "output.db"
    with sqlite3.connect(source) as db:
        db.execute("CREATE TABLE fixture (value TEXT)")
        db.execute("INSERT INTO fixture VALUES ('synthetic only')")
    key = "1234567890abcdef" * 4
    subprocess.run([str(pathlib.Path(sys.executable).parent / "waencrypt"), "--type", "15", key, str(source), str(encrypted)], check=True)
    def decrypt(secret, file, destination):
        return subprocess.run([sys.executable, "/opt/whatsapp-addon/phone-decrypt.py", str(file), str(destination)], input=secret + "\n", text=True)
    assert decrypt(key, encrypted, output).returncode == 0
    assert source.read_bytes() == output.read_bytes()
    assert decrypt("f" * 64, encrypted, root / "bad-key.db").returncode != 0
    tampered = root / "tampered.crypt15"
    blob = bytearray(encrypted.read_bytes())
    blob[len(blob) // 2] ^= 1
    tampered.write_bytes(blob)
    assert decrypt(key, tampered, root / "tampered.db").returncode != 0
    print("Authenticated crypt15 round-trip, invalid key and corrupted ciphertext verified.")

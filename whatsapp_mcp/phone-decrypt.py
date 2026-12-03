"""Private child process: key on stdin, never in OS argv or logs."""
import logging
import os
import re
import resource
import sys

os.umask(0o077)
logging.disable(logging.CRITICAL)
resource.setrlimit(resource.RLIMIT_FSIZE, (1024**3, 1024**3))
def main():
    key = sys.stdin.readline(66).strip()
    if len(sys.argv) != 3 or not re.fullmatch(r"[0-9a-fA-F]{64}", key):
        return 1
    from wa_crypt_tools import wadecrypt
    src, dst = sys.argv[1:]
    sys.argv = ["wadecrypt", "--buffer-size", "65536", key, src, dst]
    try:
        # No --force: refuse an invalid key, truncated file or invalid authentication tag.
        wadecrypt.decrypt(wadecrypt.parsecmdline())
        with open(dst, "rb") as handle:
            return 0 if handle.read(16) == b"SQLite format 3\x00" else 1
    except BaseException:
        return 1
if __name__ == "__main__":
    sys.exit(main())

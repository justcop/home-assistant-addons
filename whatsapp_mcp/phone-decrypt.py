"""Private child process: key on stdin, never in OS argv or logs."""
import logging
import os
import re
import resource
import sys

os.umask(0o077)
logging.disable(logging.CRITICAL)
def main():
    key = sys.stdin.readline(66).strip()
    if len(sys.argv) not in (3, 4) or not re.fullmatch(r"[0-9a-fA-F]{64}", key):
        return 1
    limit = int(sys.argv[3]) if len(sys.argv) == 4 else 1024**3
    if not 0 < limit <= 64 * 1024**3:
        return 1
    resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
    from wa_crypt_tools import wadecrypt
    src, dst = sys.argv[1:3]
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

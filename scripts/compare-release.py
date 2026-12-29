#!/usr/bin/env python3
"""Proves that release packages contain exactly what the reviewed commit builds, and nothing else.

  python3 -I scripts/compare-release.py <offered dir> <rebuilt dir>

<offered dir> holds SHA256SUMS and the packages of a release, <rebuilt dir> the packages made from the
reviewed commit (sign-release.sh builds them). The archives differ in every build (file times), so each
.tar.gz and .deb is read and compared: names, modes, every byte, the .deb's owners and install scripts.
Any other listed file (.dmg, .apk) must have a byte-identical copy in <rebuilt dir>. Exits 0 only when every
listed file is proven.

The reader is strict on purpose. tar, ar and dpkg each have their own idea of odd archives (a member twice,
long-name records, bytes after the end), so an archive could show one thing here and install another. Only the
plainest form is accepted: regular files and folders, no extension records, no links, nothing left over.
"""
import hashlib
import re
import sys
import zlib
from pathlib import Path

LINE = re.compile(rb"([0-9a-f]{64})  ([0-9A-Za-z_+][0-9A-Za-z._+-]*)")
MAX_UNPACKED = 1 << 30


class Refused(Exception):
    pass


def need(ok, why):
    if not ok:
        raise Refused(why)


def octal(field, what):
    text = field.rstrip(b"\0 ").lstrip(b" ")
    need(re.fullmatch(rb"[0-7]*", text), f"a strange {what} field in a tar header")
    return int(text or b"0", 8)


def gunzip(data):
    d = zlib.decompressobj(31)
    out = d.decompress(data, MAX_UNPACKED)
    need(d.eof, "a damaged or oversized gzip stream")
    need(not d.unused_data, "bytes after the end of the gzip stream")
    return out


def tar_members(data, owners):
    """[(name, type, mode, owner or None, sha256)] of a plain tar. No name comes twice, so order says nothing."""
    members, names, pos = [], set(), 0
    while True:
        head = data[pos:pos + 512]
        need(len(head) == 512, "a tar without an end")
        if head == bytes(512):
            break
        need(sum(head) - sum(head[148:156]) + 8 * 32 == octal(head[148:156], "checksum"), "a wrong tar checksum")
        kind = head[156:157]
        need(kind in (b"0", b"5"), f"a tar record of type {kind!r}, only files and folders are allowed")
        raw = head[:100]
        name = raw.split(b"\0", 1)[0]
        need(raw == name.ljust(100, b"\0") and name, "a strange name in a tar header")
        need(re.fullmatch(rb"(\./)?[0-9A-Za-z._+/-]*", name) and b".." not in name.split(b"/") and name[:1] != b"/", f"the name {name!r}")
        need(not any(head[157:257]), "a link target in a tar header")
        need(head[257:263] in (b"ustar\0", b"ustar "), "an unknown tar format")
        need(not octal(head[329:337], "device") and not octal(head[337:345], "device") and not any(head[345:512]), "extra fields in a tar header")
        key = name.rstrip(b"/").removeprefix(b"./").lower()
        need(key not in names, f"{name.decode()} twice")
        names.add(key)
        size = octal(head[124:136], "size")
        need(kind == b"0" or size == 0, "a folder with contents")
        body = data[pos + 512:pos + 512 + size]
        end = pos + 512 + (size + 511) // 512 * 512
        need(len(body) == size and not any(data[pos + 512 + size:end]), "a damaged file in the tar")
        owner = (octal(head[108:116], "owner"), octal(head[116:124], "group"), head[265:297].rstrip(b"\0"), head[297:329].rstrip(b"\0")) if owners else None
        members.append((name.decode(), kind.decode(), oct(octal(head[100:108], "mode")), owner, hashlib.sha256(body).hexdigest()))
        pos = end
    need(len(data) - pos >= 1024 and not any(data[pos:]), "bytes after the end of the tar")
    return members


def deb_members(data):
    """The three parts of a .deb, exactly, with their owners."""
    need(data[:8] == b"!<arch>\n", "no .deb")
    pos, found = 8, []
    for want in (b"debian-binary", b"control.tar.gz", b"data.tar.gz"):
        head = data[pos:pos + 60]
        need(len(head) == 60 and head[58:] == b"`\n", "a damaged .deb")
        need(head[:16].rstrip(b" ").removesuffix(b"/") == want, f"the part {head[:16]!r} where {want.decode()} belongs")
        need(re.fullmatch(rb"[0-9]+ *", head[48:58]), "a strange size in the .deb")
        size = int(head[48:58])
        body = data[pos + 60:pos + 60 + size]
        need(len(body) == size, "a damaged .deb")
        pos += 60 + size
        if size % 2:
            need(data[pos:pos + 1] in (b"\n", b"\0"), "a damaged .deb")
            pos += 1
        if want == b"debian-binary":
            need(body == b"2.0\n", "an unknown .deb format")
        else:
            found += [(want.decode(), *m) for m in tar_members(gunzip(body), owners=True)]
    need(pos == len(data), "bytes after the end of the .deb")
    return found


def contents(path):
    data = path.read_bytes()
    return deb_members(data) if path.name.endswith(".deb") else tar_members(gunzip(data), owners=False)


def prove(name, want, offered, rebuilt):
    mine = rebuilt / name
    need(mine.is_file(), "there is no such file made on this Mac to compare it with")
    if hashlib.sha256(mine.read_bytes()).hexdigest() == want:
        return "same file    "
    need(name.endswith((".tar.gz", ".deb")), "it is not the file on this Mac")
    theirs = offered / name
    need(theirs.is_file(), "the package was not downloaded")
    need(hashlib.sha256(theirs.read_bytes()).hexdigest() == want, "the package does not match SHA256SUMS")
    a, b = contents(mine), contents(theirs)
    differ = [m for m in b if m not in a] + [m for m in a if m not in b]
    need(not differ, "it differs from the reviewed commit: " + ", ".join(sorted({" ".join(m[:-4]) for m in differ})[:6]))
    return "same contents"


def main():
    offered, rebuilt = Path(sys.argv[1]), Path(sys.argv[2])
    text = (offered / "SHA256SUMS").read_bytes()
    lines = text.split(b"\n")
    try:
        need(text, "it lists nothing")
        need(lines.pop() == b"", "its last line has no end")
        parsed = [LINE.fullmatch(line) for line in lines]
        need(all(parsed), "a malformed line")
        names = [m[2].decode() for m in parsed]
        need(len({n.lower() for n in names}) == len(names), "a file is listed twice")
    except Refused as why:
        sys.exit(f"SHA256SUMS is not acceptable: {why}")
    bad = 0
    for m in parsed:
        name = m[2].decode()
        try:
            print(f"{prove(name, m[1].decode(), offered, rebuilt)}  {name}")
        except (Refused, zlib.error, OSError, ValueError) as why:
            bad += 1
            print(f"NOT PROVEN     {name}: {why}")
    if bad:
        sys.exit(f"{bad} of {len(parsed)} files are not proven")
    print(f"All {len(parsed)} files are proven.")


main()

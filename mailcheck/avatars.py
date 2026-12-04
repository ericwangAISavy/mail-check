"""Small raster profile photos stored with gateway account identities."""
import base64
import binascii
import struct
import zlib

SIZE = 96
PIXEL_BYTES = SIZE * SIZE * 3
ENCODED_SIZE = (PIXEL_BYTES + 2) // 3 * 4

SCHEMA = """
CREATE TABLE IF NOT EXISTS account_avatars (
    role TEXT NOT NULL CHECK(role IN ('admin','bidder')),
    account_id INTEGER NOT NULL,
    revision TEXT NOT NULL,
    png BLOB NOT NULL,
    PRIMARY KEY(role, account_id)
);
"""


def encode_avatar(pixels: str) -> bytes:
    """Accept only fixed-size RGB pixels and generate a metadata-free PNG."""
    try:
        if len(pixels) != ENCODED_SIZE:
            raise ValueError
        raw = base64.b64decode(pixels, validate=True)
        if len(raw) != PIXEL_BYTES:
            raise ValueError
    except (ValueError, binascii.Error):
        raise ValueError("Choose a valid profile image.") from None

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    stride = SIZE * 3
    scanlines = b"".join(b"\0" + raw[i:i + stride] for i in range(0, len(raw), stride))
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(scanlines))
            + chunk(b"IEND", b""))

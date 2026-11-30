import { describe, expect, it } from "vitest";
import { decodeSubtitleBytes } from "./subtitle-encoding.js";

const GB18030_HEX =
  "310a30303a30303a30312c303030202d2d3e2030303a30303a30342c3030300abcf2cce5d6d0cec4d7d6c4bbb2e2cad4a3acbbb6d3adc0b4b5bdcbbdc8cbd3b0d4bab2a5b7c5b8dfc7e5d3b0c6aca1a30a0a320a30303a30303a30352c303030202d2d3e2030303a30303a30392c3030300ad5e2cac7d2bbb6cecdead5fbb5c4bcf2cce5d6d0cec4b6d4b0d7b2e2cad4c4dac8dda3acc8b7b1a3d7d6b7fbb1e0c2ebcab6b1f0cdeac8abd7bcc8b7a1a30a";
const BIG5_HEX =
  "310a30303a30303a30312c303030202d2d3e2030303a30303a30342c3030300ac163c5e9a4a4a4e5a672b9f5b4fab8d5a141c577aaefa8d3a8eca870a448bc76b07cc65bbde0b0aab24db971bc76a1430a0a320a30303a30303a30352c303030202d2d3e2030303a30303a30392c3030300ab36fac4fa440ac71a7b9bee3aabac163c5e9a4a4a4e5b9efa5d5b4fab8d5a4baae65a141bd54ab4fb4e4a578bd73bd58c3d1a74fa7b9a5feb7c7bd54a1430a";
const SJIS_HEX =
  "310a30303a30303a30312c303030202d2d3e2030303a30303a30342c3030300a93fa967b8cea82cc8e9a968b83658358836782c582b78142896689e682cc8dc490b682c6967c96f382aa90b382b582ad955c8ea682b382ea82dc82b781420a0a320a30303a30303a30352c303030202d2d3e2030303a30303a30392c3030300a82b182ea82cd93fa967b8cea8356837483678357835895b68e9a8352815b836882cc8ea993ae94bb92e883658358836795b68fcd82c982c882e882dc82b781420a";
const EUCKR_HEX =
  "310a30303a30303a30312c303030202d2d3e2030303a30303a30342c3030300ac7d1b1b9beee20c0dab8b720c5d7bdbac6aec0d4b4cfb4d92e20bfb5c8ad20c0e7bbfdb0fa20c0dab8b720c0cec4dab5f9c0cc20c1a4c8aec8f720c7a5bdc3b5cbb4cfb4d92e0a0a320a30303a30303a30352c303030202d2d3e2030303a30303a30392c3030300ac0ccb0cdc0ba20c7d1b1b9beee20bfcfbcbac7fc20b9aec0da20c0cec4dab5f920c0dab5bf20b0a8c1f620c5d7bdbac6ae20b9aec0e5c0d4b4cfb4d92e0a";
const WIN1252_HEX =
  "310a30303a30303a30312c303030202d2d3e2030303a30303a30342c3030300a436166e9206e61ef76652072e973756de9206661e7616465209720e974e920e020506172697320617665632064e96ae02076752e0a0a320a30303a30303a30352c303030202d2d3e2030303a30303a30392c3030300a566f696ce0206c92e9636f6c65206ff9206c657320e96ce876657320e974756469656e74206c652063696ee96d61206575726f70e9656e2e0a";

describe("decodeSubtitleBytes (chardet + Node 22 TextDecoder)", () => {
  it("decodes UTF-8 with and without BOM cleanly", () => {
    const plain = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n你好世界\n", "utf8");
    expect(decodeSubtitleBytes(plain)).toBe("1\n00:00:01,000 --> 00:00:02,000\n你好世界\n");

    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain]);
    expect(decodeSubtitleBytes(bom)).toBe("1\n00:00:01,000 --> 00:00:02,000\n你好世界\n");
  });

  it("decodes UTF-16LE and UTF-16BE with and without BOM", () => {
    const sample = "1\r\n00:00:01,000 --> 00:00:03,000\r\n你好，星际穿越\r\n";
    const leBody = Buffer.from(sample, "utf16le");
    const leBom = Buffer.concat([Buffer.from([0xff, 0xfe]), leBody]);
    expect(decodeSubtitleBytes(leBom)).toContain("你好，星际穿越");
    expect(decodeSubtitleBytes(leBody)).toContain("你好，星际穿越");

    const beBody = Buffer.alloc(leBody.length);
    for (let i = 0; i < leBody.length; i += 2) {
      beBody[i] = leBody[i + 1]!;
      beBody[i + 1] = leBody[i]!;
    }
    const beBom = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
    expect(decodeSubtitleBytes(beBom)).toContain("你好，星际穿越");
    expect(decodeSubtitleBytes(beBody)).toContain("你好，星际穿越");
  });

  it("auto-detects GB18030, Big5, Shift_JIS, EUC-KR, and Windows-1252 via chardet WITHOUT filename hints", () => {
    expect(decodeSubtitleBytes(Buffer.from(GB18030_HEX, "hex"))).toContain("简体中文字幕测试");
    expect(decodeSubtitleBytes(Buffer.from(BIG5_HEX, "hex"))).toContain("繁體中文字幕測試");
    expect(decodeSubtitleBytes(Buffer.from(SJIS_HEX, "hex"))).toContain("日本語の字幕テストです");
    expect(decodeSubtitleBytes(Buffer.from(EUCKR_HEX, "hex"))).toContain("한국어 자막 테스트입니다");
    expect(decodeSubtitleBytes(Buffer.from(WIN1252_HEX, "hex"))).toContain("Café naïve résumé façade — été à Paris");
  });

  it("lets strong chardet consensus beat misleading filename hints (regression: GB18030 file named movie.cht.srt)", () => {
    const gbBytes = Buffer.from(GB18030_HEX, "hex");
    const decoded = decodeSubtitleBytes(gbBytes, "movie.cht.srt");
    expect(decoded).toContain("简体中文字幕测试");
    expect(decoded).not.toContain("潠");
  });

  it("uses filename hint cleanly on tiny <24-byte snippets", () => {
    // 10-byte Big5 snippet: "繁體字幕"
    const tinyBig5 = Buffer.from([0xc1, 0x63, 0xc5, 0xe9, 0xa6, 0x72, 0xb9, 0xf5]);
    expect(decodeSubtitleBytes(tinyBig5, "电影.繁中.srt")).toBe("繁體字幕");
  });

  it("detects ISO-2022-JP escapes appearing after >64 KiB ASCII preamble and long single-line GB18030", () => {
    const asciiPreamble = Buffer.from("A".repeat(70_000) + "\n", "ascii");
    // ESC $ B "日本" ESC ( B
    const isoJpTail = Buffer.from([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x1b, 0x28, 0x42]);
    const decodedIso = decodeSubtitleBytes(Buffer.concat([asciiPreamble, isoJpTail]));
    expect(decodedIso).toContain("日本");

    // >64 KiB GB18030 with NO newlines in the final 256 bytes of the 64 KiB boundary
    const gbChunk = Buffer.from("bcf2cce5d6d0cec4", "hex"); // "简体中文" (8 bytes)
    const chunks: Buffer[] = [];
    for (let i = 0; i < 9_000; i++) chunks.push(gbChunk);
    const decodedLongGb = decodeSubtitleBytes(Buffer.concat(chunks));
    expect(decodedLongGb.startsWith("简体中文")).toBe(true);
    expect(decodedLongGb).not.toContain("\uFFFD");
  });

  it("decodes short timestamp-heavy bilingual GB18030 .chs.srt cleanly instead of Latin-1 mojibake", () => {
    const gbkBytes = Buffer.from("c4e3bac3cac0bde720c7d0b6fbc5b5b1b4c0fb", "hex");
    const shortSrt = Buffer.concat([
      Buffer.from("1\r\n00:00:01,000 --> 00:00:04,500\r\n", "ascii"),
      gbkBytes,
      Buffer.from("\r\n\r\n2\r\n00:00:05,000 --> 00:00:08,000\r\nSecond line English\r\n", "ascii"),
    ]);
    const decoded = decodeSubtitleBytes(shortSrt, "Chernobyl.S01E03.chs.srt");
    expect(decoded).toContain("你好世界 切尔诺贝利");
    expect(decoded).not.toContain("Äã");
  });

  it("decodes bilingual GB18030 SRT WITHOUT filename hints (Chernobyl.S01E03.srt) while keeping valid French/Spanish Latin-1 intact", () => {
    const gbkBytes = Buffer.from("c4e3bac3cac0bde720c7d0b6fbc5b5b1b4c0fb", "hex");
    const bilingualSrt = Buffer.concat([
      Buffer.from("1\r\n00:00:01,000 --> 00:00:04,500\r\n", "ascii"),
      gbkBytes,
      Buffer.from("\r\n\r\n2\r\n00:00:05,000 --> 00:00:08,000\r\nSecond line English\r\n", "ascii"),
    ]);

    const decodedNoHint = decodeSubtitleBytes(bilingualSrt);
    expect(decodedNoHint).toContain("你好世界 切尔诺贝利");
    expect(decodedNoHint).not.toContain("Äã");

    const decodedGenericName = decodeSubtitleBytes(bilingualSrt, "Chernobyl.S01E03.srt");
    expect(decodedGenericName).toContain("你好世界 切尔诺贝利");
    expect(decodedGenericName).not.toContain("Äã");

    // Genuine French / Spanish Latin-1 subtitles must NOT be misclassified as GB18030
    const latinSrt = Buffer.from(
      "1\r\n00:00:01,000 --> 00:00:04,500\r\nCaf\xe9 r\xe9sum\xe9 ma\xf1ana\r\n\r\n2\r\n00:00:05,000 --> 00:00:08,000\r\nEspa\xf1ol et fran\xe7ais\r\n",
      "latin1",
    );
    const decodedLatin = decodeSubtitleBytes(latinSrt, "Amelie.2001.srt");
    expect(decodedLatin).toContain("Café résumé mañana");
    expect(decodedLatin).toContain("Español et français");
    expect(decodedLatin).not.toMatch(/[\u4e00-\u9fff]/);

    // Even when every Latin-1 accent is followed by ASCII letters (valid GBK byte pairs like `ñ`+`a`),
    // isolated single accents must remain Latin-1 rather than becoming rare GBK Hanzi.
    const spanishOnlySrt = Buffer.from(
      "1\r\n00:00:01,000 --> 00:00:04,500\r\nma\xf1ana espa\xf1ol ni\xf1o a\xf1os\r\n",
      "latin1",
    );
    const decodedSpanish = decodeSubtitleBytes(spanishOnlySrt, "Roma.2018.srt");
    expect(decodedSpanish).toContain("mañana español niño años");
    expect(decodedSpanish).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

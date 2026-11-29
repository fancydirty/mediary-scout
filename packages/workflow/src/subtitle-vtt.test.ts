import { describe, expect, it } from "vitest";
import { convertSubtitleToWebVtt, sanitizeAssForBrowser } from "./subtitle-vtt.js";

describe("convertSubtitleToWebVtt & sanitizeAssForBrowser", () => {
  it("converts SRT with whitespace-only blank lines, MM:SS/no-ms timestamps, font/italics/alignment tags, escaping, and sorting", () => {
    const srt = [
      "\uFEFF2",
      "00:00:05,500 --> 00:00:08,000",
      '{\\an8}<font color="#ffff00">{i}Top sign{/i}</font>',
      "   ",
      "1",
      "00:00:01,250 --> 00:00:03,500 X1:0 X2:100",
      "A & B < C --> D {literal_2026}",
      "<script>alert(1)</script>第二行",
      "",
      "3",
      "00:00:09,000 --> 00:00:08,500",
      "invalid reversed cue dropped",
      "",
      "4",
      "00:10 --> 00:12",
      "Short MM:SS cue without ms",
    ].join("\r\n");

    const vtt = convertSubtitleToWebVtt(srt, "srt");
    expect(vtt.startsWith("WEBVTT\n")).toBe(true);
    const idx1 = vtt.indexOf("00:00:01.250 --> 00:00:03.500");
    const idx2 = vtt.indexOf("00:00:05.500 --> 00:00:08.000 line:0");
    expect(idx1).toBeGreaterThan(0);
    expect(idx2).toBeGreaterThan(idx1);
    expect(vtt).toContain("A &amp; B &lt; C --&gt; D {literal_2026}");
    expect(vtt).toContain("<i>Top sign</i>");
    expect(vtt).toContain("00:00:10.000 --> 00:00:12.000\nShort MM:SS cue without ms");
    expect(vtt).not.toContain("<font");
    expect(vtt).not.toContain("<script>");
    expect(vtt).not.toContain("invalid reversed cue dropped");
  });

  it("parses ASS via ass-compiler preserving style-level bold/italic, avoiding orphan <i> lines on \\N, keeping {\\fsp2}, and skipping vector drawings", () => {
    const ass = [
      "[Script Info]",
      "ScriptType: v4.00+",
      "PlayResX: 1920",
      "PlayResY: 1080",
      "",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1",
      "Style: Narrator,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,-1,0,0,100,100,0,0,1,2,2,2,10,10,10,1",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,{\\fsp2}你好，字距正常对白\\N{\\i1}\\N斜体英文{\\i0}",
      "Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}",
      "Dialogue: 0,0:00:05.00,0:00:07.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}可见标签文字",
      "Dialogue: 0,0:00:08.00,0:00:10.00,Default,,0,0,0,,{\\an8}屏幕顶部招牌",
      "Dialogue: 0,0:00:11.00,0:00:13.00,Narrator,,0,0,0,,旁白继承样式粗斜体",
    ].join("\n");

    const vtt = convertSubtitleToWebVtt(ass, "ass");
    expect(vtt).toContain("00:00:01.000 --> 00:00:04.000");
    expect(vtt).toContain("你好，字距正常对白\n<i>斜体英文</i>");
    // No orphan empty `<i>` line from `{\i1}\N斜体英文`
    expect(vtt).not.toMatch(/^<i>$/m);
    expect(vtt).not.toContain("m 0 0 l 100 0");
    expect(vtt).toContain("可见标签文字");
    expect(vtt).toContain("00:00:08.000 --> 00:00:10.000 line:0\n屏幕顶部招牌");
    expect(vtt).toContain("<b><i>旁白继承样式粗斜体</i></b>");
  });

  it("sanitizes ASS Style Fontname and case-insensitive inline \\FN tags against CSS injection in assjs", () => {
    const maliciousAss = [
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize",
      'Style: Default,Noto";background:url(https://evil.example/x);--a:",48',
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\FNArial";color:red;url(https://evil.example)}Hello',
    ].join("\n");

    const clean = sanitizeAssForBrowser(maliciousAss);
    expect(clean).not.toContain('";');
    expect(clean).not.toContain("url(");
    expect(clean).toContain("Hello");
  });

  it("passes through VTT cleanly while stripping unsafe HTML tags", () => {
    const vtt = convertSubtitleToWebVtt(
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<script>bad()</script>Clean VTT",
      "vtt",
    );
    expect(vtt).toContain("WEBVTT");
    expect(vtt).toContain("Clean VTT");
    expect(vtt).not.toContain("<script>");
  });
});

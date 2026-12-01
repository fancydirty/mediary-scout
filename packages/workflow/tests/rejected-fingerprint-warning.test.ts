import { describe, expect, it } from "vitest";
import {
  describeRejectedFingerprintRisk,
  isExactRejectedLink,
  type RejectedResourceRef,
} from "../src/user-requests.js";

describe("isExactRejectedLink & describeRejectedFingerprintRisk (B2-2)", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;

  it("matches isExactRejectedLink strictly on non-null linkKey", () => {
    const rejected: RejectedResourceRef[] = [
      { linkKey: null, label: "A.mkv", sizeBytes: 2 * GiB },
      { linkKey: "quark:share123", label: "B.mkv", sizeBytes: 4 * GiB },
    ];

    expect(isExactRejectedLink("quark:share123", rejected)).toBe(true);
    expect(isExactRejectedLink("quark:other", rejected)).toBe(false);
    expect(isExactRejectedLink(null, rejected)).toBe(false);
    expect(isExactRejectedLink("", rejected)).toBe(false);
  });

  it("enforces ±2% size boundary and label normalization in describeRejectedFingerprintRisk", () => {
    const baseSize = 1000 * MiB;
    const rejected: RejectedResourceRef[] = [
      {
        linkKey: "115:old",
        label: "【字幕组】机动战士高达00.S01E01.1080p.WEB-DL.x264.mkv",
        sizeBytes: baseSize,
      },
    ];

    // Within 2% (+1.9% -> 1019MB, -2.0% -> 980MB) -> produces warning string
    expect(describeRejectedFingerprintRisk("机动战士高达00 S01E01 [1019MB]", rejected)).toContain(
      "⚠ 疑似与已拒绝的旧源同版本：",
    );
    expect(describeRejectedFingerprintRisk("机动战士高达00 S01E01 [980MB]", rejected)).toContain("1000 MB");

    // Outside 2% (+2.1% -> 1021MB, -2.5% -> 975MB) -> null
    expect(describeRejectedFingerprintRisk("机动战士高达00 S01E01 [1021MB]", rejected)).toBeNull();
    expect(describeRejectedFingerprintRisk("机动战士高达00 S01E01 [975MB]", rejected)).toBeNull();

    // Candidate carries no size or rejected row has null/0 size -> null
    expect(describeRejectedFingerprintRisk("机动战士高达00 S01E01 1080p", rejected)).toBeNull();
    expect(
      describeRejectedFingerprintRisk("机动战士高达00 S01E01 [1000MB]", [
        { linkKey: null, label: "机动战士高达00 S01E01.mkv", sizeBytes: null },
      ]),
    ).toBeNull();
  });

  it("truncates long rejected labels to <= 40 chars and guides agent to check rejection reason", () => {
    const veryLongLabel =
      "这是一个非常非常非常非常非常非常长的被用户拒绝过的历史旧资源文件名称前缀测试样本_S01E01_1080p.mkv";
    const rejected: RejectedResourceRef[] = [
      { linkKey: null, label: veryLongLabel, sizeBytes: Math.round(2.5 * GiB) },
    ];
    const candidate = `${veryLongLabel.replace(/\.mkv$/, "")} [2.5G]`;
    const risk = describeRejectedFingerprintRisk(candidate, rejected);

    expect(risk).not.toBeNull();
    expect(risk).toContain("⚠ 疑似与已拒绝的旧源同版本：");
    expect(risk).toContain("2.5 GB");
    expect(risk).toContain("请对照用户的拒绝理由自行判断");
    const labelPart = risk!.split("⚠ 疑似与已拒绝的旧源同版本：")[1]!.split(" · ")[0]!;
    expect(labelPart.length).toBeLessThanOrEqual(40);
    expect(labelPart.endsWith("…")).toBe(true);
  });
});

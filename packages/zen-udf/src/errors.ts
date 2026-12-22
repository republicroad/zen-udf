/**
 * ZdfError 结构化错误类（7.0.1 API 契约显式化）：存量 throw 逐字收编——message
 * 不变（宿主 message 断言兼容），仅 Error → ZdfError 附加 code/key 结构化列。
 * 行为兼容：extends Error——宿主 instanceof Error 与 try/catch 形态不变。
 */

export type ZdfErrorCode =
  | "SUB_DECISION_NOT_REGISTERED"
  | "DECISION_NOT_FOUND"
  | "ALREADY_EXISTS"
  | "NOT_EXISTS"
  | "INVALID_PARAM"
  | "NAME_CONFLICT"
  | "NOT_REGISTERED"
  | "MISSING_PARTITION";

export class ZdfError extends Error {
  readonly code: ZdfErrorCode;
  readonly key?: string;
  constructor(code: ZdfErrorCode, message: string, key?: string) {
    super(message);
    this.name = "ZdfError";
    this.code = code;
    this.key = key;
  }
}

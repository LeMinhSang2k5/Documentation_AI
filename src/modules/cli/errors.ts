// Lỗi riêng của module CLI: cùng gốc CliError để phân biệt với lỗi hệ thống.

/** Gốc của mọi lỗi trong module CLI. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Không tìm thấy job theo đường dẫn / job_id người dùng nhập. */
export class JobNotFoundError extends CliError {
  constructor(public readonly input: string) {
    super(`không tìm thấy job '${input}'`);
  }
}

/** File mẫu index.html thiếu chỗ chèn (thà báo lỗi còn hơn ra trang trống). */
export class TemplateSlotError extends CliError {
  constructor(public readonly slot: string) {
    super(`index.html mẫu thiếu ${slot}`);
  }
}

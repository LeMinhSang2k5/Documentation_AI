import type { GenerateResult, JobSource, PageRenderer, PreviewSink } from "../types.js";

/**
 * Điều phối: đọc job -> render HTML -> ghi preview.
 * Chỉ biết tới interface, không biết đọc / ghi ở đâu (truyền class cụ thể vào constructor).
 */
export class PreviewGenerator {
  constructor(
    private readonly source: JobSource,
    private readonly renderer: PageRenderer,
    private readonly sink: PreviewSink,
  ) {}

  /** Các file job cần sinh: một job theo <input>, bỏ trống thì mọi job. */
  async files(input?: string): Promise<string[]> {
    return input ? [this.source.resolve(input)] : this.source.list();
  }

  /** Sinh preview cho một job; lỗi không ném ra mà trả về trong kết quả, để job sau vẫn chạy. */
  async generate(file: string): Promise<GenerateResult> {
    try {
      const { job, metrics } = await this.source.load(file);
      const html = await this.renderer.render(job, metrics);
      const out = await this.sink.write(this.sink.outDir(file), html);
      return { ok: true, file, out };
    } catch (err) {
      return { ok: false, file, error: (err as Error).message };
    }
  }
}

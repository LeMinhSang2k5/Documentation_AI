import { Command } from "commander";
import { PreviewGenerator } from "./core/generator.js";
import { JobReader } from "./core/reader.js";
import { PreviewWriter } from "./core/writer.js";
import { PreviewRenderer } from "./render/renderer.js";

const generator = new PreviewGenerator(
  new JobReader(),
  new PreviewRenderer(),
  new PreviewWriter(),
);

const program = new Command();

program.name("preview").version("0.1.0");
program
  .command("generate")
  .argument(
    "[path]",
    "file json, thư mục job hoặc job_id (bỏ trống = mọi job trong data/jobs)",
  )
  .action(async (input?: string) => {
    const files = await generator.files(input);
    console.log(`Tìm thấy ${files.length} job`);

    for (const file of files) {
      const result = await generator.generate(file);
      if (result.ok) console.log(`- ${result.file} -> ${result.out}`);
      else {
        console.log(`- ${result.file}: lỗi ${result.error}`);
        process.exitCode = 1;
      }
    }
  });

try {
  await program.parseAsync(process.argv);
} catch (err) {
  console.log(`Lỗi: ${(err as Error).message}`);
  process.exitCode = 1;
}

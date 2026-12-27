import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ApprovalCard } from "./ApprovalCard";
import { ProgramOutput, readProgramResult } from "./ProgramOutput";

const answer = {
  status: "ok",
  stdout: "7\n",
  stderr: "",
  seconds: 0.4,
  files: [
    { name: "chart.png", size: 16668, url: "https://api.example.com/storage/v1/x" },
    { name: "odd.txt", size: 5, url: "javascript:alert(1)" },
  ],
};

describe("what a program answered", () => {
  it("shows the output and links to the files", () => {
    render(<ProgramOutput result={readProgramResult(JSON.stringify(answer))!} />);
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("chart.png").getAttribute("href")).toBe(answer.files[0].url);
    expect(screen.getByText("17 KB")).toBeTruthy();
  });

  it("makes no link of anything but a web address", () => {
    render(<ProgramOutput result={readProgramResult(JSON.stringify(answer))!} />);
    expect(screen.getByText(/odd\.txt/).closest("a")).toBeNull();
  });

  it("leaves other answers to the ordinary view", () => {
    for (const other of ['{"error":"switched off"}', '{"status":"ok","std', "null", "5", [], undefined]) {
      expect(readProgramResult(other)).toBeNull();
    }
  });
});

describe("the question before a program runs", () => {
  it("shows the whole program", () => {
    const code = "import pandas as pd\nprint(pd.__version__)";
    const { container } = render(
      <ApprovalCard
        runId="r"
        toolName="code_execute"
        toolInput={{ language: "python", code, files: [{ bucket: "files", path: "a.csv" }] }}
        message="This agent wants to run a program"
        onApprove={async () => {}}
      />
    );
    expect(container.textContent).toContain("import pandas as pd");
    expect(container.textContent).toContain("print(pd.__version__)");
    expect(container.textContent).toContain("a.csv");
  });
});

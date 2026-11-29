import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import {
  ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

function Composer({
  editorRef,
  onCommandKeyDown,
  vimMode = true,
}: Pick<ComposerPromptEditorProps, "editorRef" | "onCommandKeyDown"> & { vimMode?: boolean }) {
  const [value, setValue] = useState("one **two** three\nfour five\nsix seven");
  const [cursor, setCursor] = useState(0);
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      contextRecords={new Map()}
      skills={[]}
      placeholder=""
      disabled={false}
      richTextEnabled
      vimMode={vimMode}
      value={value}
      cursor={cursor}
      {...(onCommandKeyDown ? { onCommandKeyDown } : {})}
      onChange={(value, cursor) => {
        setValue(value);
        setCursor(cursor);
      }}
      onPaste={() => {}}
    />
  );
}

it("applies counted operators, text objects, visual line yanks and normal-mode undo to the draft", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer editorRef={editorRef} />);
  const editor = screen.getByTestId("composer-editor");
  await expect.element(editor).toHaveAttribute("data-composer-vim-mode", "true");
  editorRef.current?.focus();

  await userEvent.keyboard("2dd");
  expect(editorRef.current?.readSnapshot().value).toBe("six seven");
  await userEvent.keyboard("wciwEIGHT{Escape}");
  expect(editorRef.current?.readSnapshot().value).toBe("six EIGHT");
  await userEvent.keyboard("Vyp");
  expect(editorRef.current?.readSnapshot().value).toBe("six EIGHT\nsix EIGHT");
  await userEvent.keyboard("u");
  expect(editorRef.current?.readSnapshot().value).toBe("six EIGHT");
});

it("lets Vim own Normal-mode Enter and passes Insert-mode Enter to the composer", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const send = vi.fn();
  const onCommandKeyDown = (key: string) => {
    if (key !== "Enter") return false;
    send();
    return true;
  };
  await using screen = await render(
    <Composer editorRef={editorRef} onCommandKeyDown={onCommandKeyDown} />,
  );
  await expect
    .element(screen.getByTestId("composer-editor"))
    .toHaveAttribute("data-composer-vim-mode", "true");
  editorRef.current?.focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("/five{Enter}");
  expect(send).not.toHaveBeenCalled();
  expect(editorRef.current?.readSnapshot().expandedCursor).toBe("one **two** three\nfour ".length);
  await userEvent.keyboard("i{Enter}");
  expect(send).toHaveBeenCalledOnce();
});

it("returns to the rich editor with the same draft when Vim mode is turned off", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer editorRef={editorRef} />);
  const editor = screen.getByTestId("composer-editor");
  await expect.element(editor).toHaveAttribute("data-composer-vim-mode", "true");
  editorRef.current?.focus();
  await userEvent.keyboard("Gdd");
  const before = editorRef.current?.readSnapshot().value;
  await screen.rerender(<Composer editorRef={editorRef} vimMode={false} />);
  await expect.element(editor).toHaveAttribute("data-composer-rich-text", "true");
  expect(editorRef.current?.readSnapshot().value).toBe(before);
});

it("keeps both attachments when two pastes finish at the same captured selection", async () => {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  await using screen = await render(<Composer editorRef={editorRef} />);
  await expect
    .element(screen.getByTestId("composer-editor"))
    .toHaveAttribute("data-composer-vim-mode", "true");
  editorRef.current?.focus();
  await userEvent.keyboard("ve");

  const first = editorRef.current?.captureAttachmentInsertion();
  const second = editorRef.current?.captureAttachmentInsertion();
  expect(first?.insert([{ kind: "file", contextId: "file_one", label: "one.txt" }])).toBe(true);
  expect(second?.insert([{ kind: "file", contextId: "file_two", label: "two.txt" }])).toBe(true);
  expect(editorRef.current?.readSnapshot().contextIds).toEqual(["file_one", "file_two"]);
});

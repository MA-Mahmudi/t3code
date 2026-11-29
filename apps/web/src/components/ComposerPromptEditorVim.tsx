import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  Annotation,
  Compartment,
  EditorState,
  MapMode,
  Prec,
  type Transaction,
} from "@codemirror/state";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type RefObject,
} from "react";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";

import { collapseExpandedComposerCursor, expandCollapsedComposerCursor } from "~/composer-logic";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  collectInlineContextIds,
  inlineContextReferenceReplacement,
} from "~/lib/composerContextReferences";
import { cn } from "~/lib/utils";
import type {
  ComposerPromptEditorHandle,
  ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";
import { importPastedComposerText, readPastedComposerClipboard } from "./composerInlineTokenPaste";
import { didComposerSelectionChangeVisibly } from "./composerSelection";

const composerTheme = EditorView.theme({
  "&.cm-editor": { outline: "none" },
  ".cm-scroller": { maxHeight: "13rem", fontFamily: "inherit", lineHeight: "1.625" },
  ".cm-content": { minHeight: "calc(2lh + 0.5rem)", padding: "0" },
  ".cm-line": { padding: "0" },
  ".cm-panels": { backgroundColor: "transparent", color: "var(--muted-foreground)" },
  ".cm-panels-bottom": { border: "none" },
  ".cm-vim-panel": { fontSize: "0.75rem", paddingTop: "0.25rem" },
  ".cm-fat-cursor, .cm-cursor": { borderColor: "var(--foreground)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--foreground) 20%, transparent)",
  },
});

const attachmentInsertion = Annotation.define<{ order: number; from: number; end: number }>();

function composerConfig(
  props: Pick<
    ComposerPromptEditorProps,
    "activeSuggestionId" | "ariaLabel" | "disabled" | "placeholder" | "suggestionListId"
  >,
) {
  return [
    EditorState.readOnly.of(props.disabled),
    EditorView.editable.of(!props.disabled),
    EditorView.contentAttributes.of({
      "data-testid": "composer-editor",
      "data-composer-vim-mode": "true",
      "aria-multiline": "true",
      ...(props.disabled ? { "aria-readonly": "true" } : {}),
      "aria-placeholder": props.placeholder,
      ...(props.ariaLabel ? { "aria-label": props.ariaLabel } : {}),
      ...(!props.disabled && props.suggestionListId
        ? {
            "aria-autocomplete": "list",
            "aria-haspopup": "listbox",
            ...(props.activeSuggestionId
              ? {
                  "aria-controls": props.suggestionListId,
                  "aria-activedescendant": props.activeSuggestionId,
                }
              : {}),
          }
        : {}),
    }),
  ];
}

function readSnapshot(view: EditorView, literalText: boolean) {
  const value = view.state.doc.toString();
  const expandedCursor = view.state.selection.main.head;
  return {
    value,
    expandedCursor,
    cursor: collapseExpandedComposerCursor(value, expandedCursor, literalText),
    contextIds: literalText ? [] : collectInlineContextIds(value),
    suppressSuggestions: !getCM(view)?.state.vim?.insertMode,
  };
}

function changedRange(previous: string, next: string) {
  let from = 0;
  let to = previous.length;
  let end = next.length;
  while (from < to && from < end && previous[from] === next[from]) from++;
  while (to > from && end > from && previous[to - 1] === next[end - 1]) {
    to--;
    end--;
  }
  return { from, to, insert: next.slice(from, end) };
}

export default function ComposerPromptEditorVim(
  props: ComposerPromptEditorProps & { restoreFocusRef: RefObject<boolean> },
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const attachmentCaptures = useRef(new Set<(transaction: Transaction) => void>());
  const nextAttachmentOrder = useRef(0);
  const [config] = useState(() => new Compartment());
  const readProps = useStableCallback(() => props);
  const literalText = props.literalText ?? false;
  const { restoreFocusRef } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the CodeMirror view and resets its history and Vim state when a different draft opens
  useLayoutEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    const initial = readProps();
    const view = new EditorView({
      parent,
      doc: initial.value,
      selection: {
        anchor: expandCollapsedComposerCursor(initial.value, initial.cursor, literalText),
      },
      extensions: [
        composerTheme,
        EditorView.lineWrapping,
        EditorState.allowMultipleSelections.of(true),
        drawSelection(),
        history(),
        config.of(composerConfig(initial)),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event, view) {
              if (view.state.readOnly || event.isComposing || event.keyCode === 229) return false;
              const insertMode = getCM(view)?.state.vim?.insertMode === true;
              const modifiedEnter = event.key === "Enter" && (event.ctrlKey || event.metaKey);
              if (!insertMode && !modifiedEnter) return false;
              const handled = readProps().onCommandKeyDown?.(event.key, event) ?? false;
              // Escape dismisses app suggestions and still returns the editor to Normal mode.
              if (!handled || event.key === "Escape") return false;
              event.preventDefault();
              event.stopPropagation();
              return true;
            },
          }),
        ),
        vim({ status: true }),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && attachmentCaptures.current.size > 0) {
            for (const transaction of update.transactions) {
              for (const capture of attachmentCaptures.current) capture(transaction);
            }
          }
          if (
            (!update.docChanged && !update.selectionSet) ||
            update.transactions.every((tr) => tr.isUserEvent("composer.sync"))
          )
            return;
          const { onChange, onVisibleSelectionChange } = readProps();
          const snapshot = readSnapshot(update.view, literalText);
          onChange(
            snapshot.value,
            snapshot.cursor,
            snapshot.expandedCursor,
            snapshot.suppressSuggestions,
            snapshot.contextIds,
            update.docChanged,
            update.transactions.some((tr) => tr.isUserEvent("undo") || tr.isUserEvent("redo")),
          );
          const before = update.startState.selection.main;
          const after = update.state.selection.main;
          if (
            didComposerSelectionChangeVisibly(
              { start: before.from, end: before.to },
              { start: after.from, end: after.to },
            )
          ) {
            onVisibleSelectionChange?.();
          }
        }),
      ],
    });
    viewRef.current = view;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      if (!view.state.readOnly) view.focus();
    }
    return () => {
      restoreFocusRef.current = view.hasFocus;
      viewRef.current = null;
      attachmentCaptures.current.clear();
      view.destroy();
    };
  }, [config, literalText, readProps, restoreFocusRef]);

  const { value, cursor } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies controlled sends, completion edits and draft replacements to CodeMirror
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const previous = view.state.doc.toString();
    if (
      previous === value &&
      collapseExpandedComposerCursor(value, view.state.selection.main.head, literalText) === cursor
    )
      return;
    view.dispatch({
      ...(previous === value ? {} : { changes: changedRange(previous, value) }),
      selection: { anchor: expandCollapsedComposerCursor(value, cursor, literalText) },
      userEvent: "composer.sync",
      scrollIntoView: view.hasFocus,
    });
  }, [cursor, literalText, value]);

  const { activeSuggestionId, ariaLabel, disabled, placeholder, suggestionListId } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps CodeMirror editable state and ARIA attributes aligned with the composer
  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: config.reconfigure(
        composerConfig({ activeSuggestionId, ariaLabel, disabled, placeholder, suggestionListId }),
      ),
    });
  }, [activeSuggestionId, ariaLabel, config, disabled, placeholder, suggestionListId]);

  useImperativeHandle(
    props.editorRef,
    (): ComposerPromptEditorHandle => {
      const focusAt = (cursor?: number) => {
        const view = viewRef.current;
        if (!view || view.state.readOnly) return;
        if (cursor !== undefined) {
          const anchor = expandCollapsedComposerCursor(
            view.state.doc.toString(),
            cursor,
            literalText,
          );
          view.dispatch({ selection: { anchor }, scrollIntoView: true });
        }
        view.focus();
      };
      return {
        focus: () => focusAt(),
        focusAt,
        focusAtEnd: () => focusAt(Infinity),
        enterInsertMode: () => {
          const view = viewRef.current;
          const cm = view && !view.state.readOnly ? getCM(view) : null;
          if (!cm || cm.state.vim?.insertMode) return;
          Vim.handleKey(cm, "<Esc>", "user");
          Vim.handleKey(cm, "i", "user");
        },
        pasteAtCodeBlockEnd: () => false,
        // The citation remains in the Markdown draft; source mode has no inline chip popover.
        requestCitationComment: () => {},
        readSelectionRange: () => {
          const range = viewRef.current?.state.selection.main;
          return { start: range?.from ?? 0, end: range?.to ?? 0 };
        },
        readSnapshot: () => {
          const view = viewRef.current;
          const { value, cursor } = readProps();
          return view
            ? readSnapshot(view, literalText)
            : {
                value,
                cursor,
                expandedCursor: expandCollapsedComposerCursor(value, cursor, literalText),
                contextIds: literalText ? [] : collectInlineContextIds(value),
              };
        },
        captureAttachmentInsertion: () => {
          const view = viewRef.current;
          if (!view || literalText) return undefined;
          const order = nextAttachmentOrder.current++;
          let { from, to } = view.state.selection.main;
          let lost = false;
          const track = (transaction: Transaction) => {
            const { changes } = transaction;
            const earlier = transaction.annotation(attachmentInsertion);
            const followsEarlier = earlier !== undefined && earlier.order < order;
            if (followsEarlier && from === earlier.from) {
              from = to = earlier.end;
              return;
            }
            const start = changes.mapPos(from, -1, MapMode.TrackDel);
            const end = changes.mapPos(to, -1, MapMode.TrackDel);
            if (start === null || end === null) {
              lost = true;
              return;
            }
            const selectionReplaced =
              from !== to &&
              (changes.mapPos(from, -1, MapMode.TrackAfter) === null ||
                changes.mapPos(to, -1, MapMode.TrackBefore) === null);
            from = start;
            to = selectionReplaced ? start : end;
          };
          const dispose = () => {
            attachmentCaptures.current.delete(track);
          };
          attachmentCaptures.current.add(track);
          return {
            dispose,
            insert(references) {
              dispose();
              if (lost || view !== viewRef.current || references.length === 0) return false;
              const edit = inlineContextReferenceReplacement(
                view.state.doc.toString(),
                { start: from, end: to },
                references,
              );
              view.dispatch({
                changes: { from: edit.start, to: edit.end, insert: edit.text },
                annotations: attachmentInsertion.of({
                  order,
                  from: edit.start,
                  end: edit.start + edit.text.length,
                }),
                userEvent: "input.paste",
              });
              return true;
            },
          };
        },
        isCaretOnVisualEdge: (edge) => {
          const view = viewRef.current;
          if (!view) return false;
          const range = view.state.selection.main;
          return (
            range.empty &&
            (view.state.doc.length === 0 ||
              view.moveVertically(range, edge === "end").head === range.head)
          );
        },
      };
    },
    [literalText, readProps],
  );

  const handleCopyCut = (event: ClipboardEvent, cut: boolean) => {
    const view = viewRef.current;
    if (!view || (cut && view.state.readOnly)) return;
    const text = view.state.selection.ranges
      .map(({ from, to }) => view.state.sliceDoc(from, to))
      .join("\n");
    if (!text) return;
    const ids = literalText ? [] : collectInlineContextIds(text);
    const fragment = ids.length ? props.buildContextClipboardFragment?.(ids) : null;
    if (!fragment) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
    event.clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
    event.clipboardData.setData("text/html", encodeComposerContextClipboardHtml(text, fragment));
    if (cut) view.dispatch(view.state.replaceSelection(""), { userEvent: "delete.cut" });
  };

  return (
    <div
      className={cn(
        "relative grid grid-cols-[minmax(0,1fr)] font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
        props.containerClassName,
      )}
    >
      <div
        ref={containerRef}
        className={cn("col-start-1 row-start-1", props.className)}
        onCopyCapture={(event) => handleCopyCut(event, false)}
        onCutCapture={(event) => handleCopyCut(event, true)}
        onPasteCapture={(event) => {
          const view = viewRef.current;
          if (!view) return;
          let paste = readPastedComposerClipboard(event.clipboardData, literalText);
          props.onPaste(event, (plainTextOnly) => {
            if (plainTextOnly) paste = readPastedComposerClipboard(event.clipboardData, true);
            return paste;
          });
          if (event.defaultPrevented || view.state.readOnly || !paste.text) return;
          event.preventDefault();
          const text = importPastedComposerText(paste, props.importContextFragment);
          view.dispatch(view.state.replaceSelection(text), {
            userEvent: "input.paste",
            scrollIntoView: true,
          });
        }}
      />
      {value.length === 0 && props.contextRecords.size === 0 && placeholder ? (
        <div
          className={cn(
            "pointer-events-none relative col-start-1 row-start-1 leading-relaxed text-placeholder",
            props.placeholderClassName,
          )}
        >
          {placeholder}
          {props.placeholderSuffix}
        </div>
      ) : null}
    </div>
  );
}

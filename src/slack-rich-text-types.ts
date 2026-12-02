export interface RichTextStyle {
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
}

export interface RichTextTextElement {
  type: "text";
  text: string;
  style?: RichTextStyle;
}

export interface RichTextLinkElement {
  type: "link";
  url: string;
  text?: string;
  style?: RichTextStyle;
}

export interface RichTextEmojiElement {
  type: "emoji";
  name: string;
}

export interface RichTextUserElement {
  type: "user";
  user_id: string;
  style?: RichTextStyle;
}

export interface RichTextChannelElement {
  type: "channel";
  channel_id: string;
  style?: RichTextStyle;
}

export interface RichTextUsergroupElement {
  type: "usergroup";
  usergroup_id: string;
  style?: RichTextStyle;
}

export interface RichTextBroadcastElement {
  type: "broadcast";
  range: "here" | "channel" | "everyone";
  style?: RichTextStyle;
}

export type RichTextInlineElement =
  | RichTextTextElement
  | RichTextLinkElement
  | RichTextEmojiElement
  | RichTextUserElement
  | RichTextChannelElement
  | RichTextUsergroupElement
  | RichTextBroadcastElement;

export interface RichTextSectionElement {
  type: "rich_text_section";
  elements: RichTextInlineElement[];
}

export interface RichTextListElement {
  type: "rich_text_list";
  style: "bullet" | "ordered";
  indent?: number;
  offset?: number;
  border?: 0 | 1;
  elements: RichTextSectionElement[];
}

export interface RichTextQuoteElement {
  type: "rich_text_quote";
  border?: 0 | 1;
  elements: RichTextInlineElement[];
}

export interface RichTextPreformattedElement {
  type: "rich_text_preformatted";
  border?: 0 | 1;
  elements: [RichTextTextElement];
}

export type RichTextSubElement =
  | RichTextSectionElement
  | RichTextListElement
  | RichTextQuoteElement
  | RichTextPreformattedElement;

export interface RichTextBlock {
  type: "rich_text";
  elements: RichTextSubElement[];
}

export interface DividerBlock {
  type: "divider";
}

export interface TableRawTextCell {
  type: "raw_text";
  text: string;
}

export interface TableRichTextCell {
  type: "rich_text";
  elements: [RichTextSectionElement];
}

export type TableCell = TableRawTextCell | TableRichTextCell;

export interface TableColumnSetting {
  align?: "left" | "center" | "right";
  is_wrapped?: boolean;
}

export interface TableBlock {
  type: "table";
  rows: TableCell[][];
  column_settings?: TableColumnSetting[];
}

export interface ContextMrkdwnElement {
  type: "mrkdwn";
  text: string;
  verbatim?: boolean;
}

export interface ContextPlainTextElement {
  type: "plain_text";
  text: string;
}

export interface ContextBlock {
  type: "context";
  elements: Array<ContextMrkdwnElement | ContextPlainTextElement>;
}

export type SlackBlock =
  | RichTextBlock
  | DividerBlock
  | TableBlock
  | ContextBlock;

export interface InlineCompileOptions {
  allowBroadcast?: boolean;
  allowUsergroupMention?: boolean;
}

export interface CompileOptions extends InlineCompileOptions {
  footerBlocks?: ContextBlock[];
  footerFallbackLines?: string[];
  maxBlocksPerMessage?: number;
  maxCharsPerMessage?: number;
  maxCharsPerBlock?: number;
  maxFallbackChars?: number;
}

export interface CompiledMessageChunk {
  blocks: SlackBlock[];
  fallbackText: string;
  stats: {
    blockCount: number;
    charCount: number;
    tableCount: number;
  };
}

export interface CompileResult {
  chunks: CompiledMessageChunk[];
  warnings: string[];
  suppressedBroadcasts: string[];
  suppressedUsergroups: string[];
}

export interface PlainTextFallbackChunk {
  text: string;
}

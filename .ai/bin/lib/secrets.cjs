'use strict';
// Shared output-boundary scan. Existing launch-record shapes plus the protocol
// journal assignment shapes; never return or echo the matched credential.
// Every pattern carries a fixed label: secretKind names the class that matched (the launcher refusal of a credential-shaped packet says which
// class stopped it) and never the matched text.
// A value that is already masked is not a credential. The closed list of masks: a run of asterisks, x, X, # or the bullet, or one of
// the words redacted, masked, hidden, removed in lower, upper or capital case, bare or inside a matching [] or <> pair. The exemption
// is strict and has no label or length carve-out: the whole remainder of the line after the assignment operator must be one mask,
// optionally inside one matching pair of quotes or brackets, then only blanks and at most one closing character (, ; ) ] } or a quote)
// up to the end of the line. Any other non-blank content after the mask on the same line is refused, whatever its length or wording.
// A line break ends the line, with one exception: when the next non-blank line holds one bare token of six or more characters and
// nothing else, that token is the value carried to the next line and is refused, as it is after an empty assignment. A journal label
// alone on its line (Agent:, Action:, Result:, Next step:, Open:) is not a value and is passed over like a blank line. Any other next
// line is a new line and is judged alone.
// A line ends at a line feed (alone or after a carriage return) or at the end of the text; a carriage return alone does not end it.
// The same exemption holds for the quoted assignment rule: its names are read in any letter case, its mask only as listed.
// Name spelling is case-insensitive; mask spelling remains the closed list below.
const MASK_WORD = String.raw`(?:REDACTED|redacted|Redacted|MASKED|masked|Masked|HIDDEN|hidden|Hidden|REMOVED|removed|Removed)`;
const MASK_BARE = String.raw`(?:[*xX#•]+|\[${MASK_WORD}\]|<${MASK_WORD}>|${MASK_WORD})`;
const MASK_WRAPPED = String.raw`(?:"${MASK_BARE}"|'${MASK_BARE}'|\(${MASK_BARE}\)|\[${MASK_BARE}\]|\{${MASK_BARE}\}|<${MASK_BARE}>|${MASK_BARE})`;
const BLANK = String.raw`[^\S\r\n]`;
const END = String.raw`(?=\r?\n|\r?$)`;
const MASK_LINE = String.raw`${MASK_WRAPPED}${BLANK}*(?:[,;)\]}'"]${BLANK}*)?${END}`;
// A mask, also one opened and not closed, with anything else after it on its line: a short token, a label, a value.
const MASK_THEN_MORE = String.raw`["'(\[{<]?${MASK_BARE}${BLANK}*(?:\S|\r(?!\n|$))`;
const anyCase = text => text.replace(/[A-Za-z]/g, ch => `[${ch.toUpperCase()}${ch.toLowerCase()}]`);
// A whole-line mask, then the next line that is neither blank nor a label alone is one bare token of six or more characters.
const JOURNAL_LABEL = String.raw`(?:Agent|Action|Result|Next step|Open):`;
const MASK_THEN_VALUE_LINE = String.raw`${MASK_LINE}(?:${BLANK}*(?:${JOURNAL_LABEL}${BLANK}*)?\r?\n)+${BLANK}*(?!${JOURNAL_LABEL}${BLANK}*${END})\S{6,}${BLANK}*${END}`;
const ASSIGNMENT_NAMES = anyCase('API_KEY|TOKEN|SECRET|PASSWORD');
// Keep the original uppercase rule and the quoted rule ahead of new syntax:
// their established labels and mask checks remain authoritative for those forms.
const ASSIGNMENT_HEAD = String.raw`\b(?:[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*|(?:API_KEY|TOKEN|SECRET|PASSWORD)=)`;
const CASE_ASSIGNMENT_HEAD = String.raw`\b(?:[A-Za-z][A-Za-z0-9_]*_(?:${ASSIGNMENT_NAMES})\s*=\s*|(?:${ASSIGNMENT_NAMES})=)`;
// Route by syntax before scanning a value, so the complementary grammar cannot
// rescue a missing legacy value/mask check or change its established class label.
const LEGACY_ASSIGNMENT_START = String.raw`\b(?:[A-Za-z][A-Za-z0-9_]*(?:${ASSIGNMENT_NAMES})\s*(?==)|(?:${ASSIGNMENT_NAMES})(?==))`;
const UPPER_ASSIGNMENT_START = String.raw`\b(?:[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*(?==)|(?:API_KEY|TOKEN|SECRET|PASSWORD)(?==))`;
const QUOTED_VALUE = String.raw`['"][^'"\r\n]{6,}['"]`;
const ASSIGNMENT_VALUE = String.raw`(?:(?!${MASK_LINE})\S{6,}|(?!${MASK_LINE})${MASK_THEN_MORE}|${MASK_THEN_VALUE_LINE}|(?!${MASK_LINE})${QUOTED_VALUE})`;
const QUOTED_NAMES = String.raw`(?:${anyCase('SESSION_SECRET|ADMIN_TOKEN|API_KEY|AUTH_TOKEN|PRIVATE_KEY|SECRET_KEY')}|${anyCase('WEB_ONBOARD_')}[A-Za-z_]+)`;
const QUOTED_ASSIGNMENT_START = String.raw`${QUOTED_NAMES}[ \t]*=[ \t]*(?=['"][^'"]{8,}['"])`;
// New forms accept literal credential payloads, not arbitrary source expressions.
// Inline prefixes and headers end at a name separator; an env assignment
// occupying a data line also retains the legacy prefix without a separator.
// A bare payload is complete at a value delimiter; quotes have to pair. References,
// templates, calls and member access are outside this literal grammar.
const LITERAL_END = String.raw`(?=${BLANK}|[,;)\]}]|\r?\n|$)`;
const LITERAL_BARE = String.raw`(?!undefined${LITERAL_END})(?:[A-Za-z0-9_!@#%&*+/:~?=-]|\$(?!\{)){6,}${LITERAL_END}`;
const LITERAL_QUOTED = String.raw`(?:"(?:(?!\$\{)[^"\r\n]){6,}"|'(?:(?!\$\{)[^'\r\n]){6,}')`;
// Put the carried-value alternative first so the legacy mutation anchor stays unique.
const LITERAL_VALUE = String.raw`(?:${MASK_THEN_VALUE_LINE}|(?!${MASK_LINE})(?:${LITERAL_QUOTED}|${LITERAL_BARE})|(?!${MASK_LINE})${MASK_THEN_MORE})`;
const DATA_LINE = String.raw`(?:^|(?<=\n))${BLANK}*(?:(?:Agent|Action|Result|Next step|Open):${BLANK}*)?`;
const CASE_LINE_HEAD = String.raw`\b(?:[A-Za-z][A-Za-z0-9_]*(?:${ASSIGNMENT_NAMES})\s*=\s*|(?:${ASSIGNMENT_NAMES})=)`;
const NEW_ASSIGNMENT = String.raw`(?!${UPPER_ASSIGNMENT_START})(?!${QUOTED_ASSIGNMENT_START})${CASE_ASSIGNMENT_HEAD}${LITERAL_VALUE}|${DATA_LINE}(?!${UPPER_ASSIGNMENT_START})(?!${QUOTED_ASSIGNMENT_START})${CASE_LINE_HEAD}${LITERAL_VALUE}`;
const CREDENTIAL_NAME = String.raw`(?:[A-Za-z][A-Za-z0-9_-]*[_-])?(?:${anyCase('API_KEY|API-KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|PRIVATE-KEY|SECRET_KEY|SECRET-KEY')})`;
// Complement the legacy grammars without scanning them twice. Quotes on JSON keys must pair.
// Ambiguous bare assignments and headers take a quoted value or a single bare value on the line;
// this keeps descriptions such as "the TOKEN = value of the run" outside the grammar.
const OTHER_HEAD = String.raw`(?<![A-Za-z0-9_-])(?:"${CREDENTIAL_NAME}"|'${CREDENTIAL_NAME}')${BLANK}*[=:]${BLANK}*`;
const BARE_HEAD = String.raw`(?!${LEGACY_ASSIGNMENT_START})(?!${QUOTED_ASSIGNMENT_START})${CREDENTIAL_NAME}(?![A-Za-z0-9_-])${BLANK}*[=:]${BLANK}*`;
const OTHER_VALUE_START = String.raw`(?=['"]|${MASK_WRAPPED}|\S+${BLANK}*${END})`;
const PROSE_HEAD = String.raw`(?:${anyCase('TOKEN|SECRET|PASSWORD')})(?![A-Za-z0-9_-])${BLANK}*[=:]`;
// Bare headers occupy a line; quoted JSON keys may occur inside an object.
// This distinguishes env/header data from unquoted object properties in source.
const OTHER_CONTEXT = String.raw`(?:(?!${PROSE_HEAD})|(?=${BARE_HEAD}${OTHER_VALUE_START}))`;
const OTHER_LITERAL = String.raw`(?:${OTHER_HEAD}${LITERAL_VALUE}|${DATA_LINE}${OTHER_CONTEXT}${BARE_HEAD}${LITERAL_VALUE})`;
// A value that fills its data line proves itself without the separator of the name (apiKey: value) and may hold an inner dot or a caret;
// after a blank a comment may follow it. A chain of names joined by dots is a member access, except right behind the equals sign, where
// it is env data (api_key=abc.defghij). A value with a comma behind it is a property of source, a final dot ends a sentence, and a key
// is ASCII, so a word of another alphabet stays prose. The last field of an object has no comma: when the next line closes the brace, a
// name or a chain of names without a digit is a reference to a variable; a value with a digit there stays a key.
const LINE_NAME = String.raw`(?:[A-Za-z][A-Za-z0-9_-]*)?(?:${anyCase('API[_-]?KEY|TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY|SECRET[_-]?KEY')})`;
const LINE_HEAD = String.raw`(?:(?!${UPPER_ASSIGNMENT_START})${CASE_LINE_HEAD}|(?!${LEGACY_ASSIGNMENT_START})${LINE_NAME}(?![A-Za-z0-9_-])${BLANK}*[=:]${BLANK}*)`;
const LINE_CHAR = String.raw`(?:[A-Za-z0-9_!@#%&*+/:~?=^-]|\$(?!\{))`;
const LINE_BARE = String.raw`(?!undefined${LITERAL_END})(?:${LINE_CHAR}|\.){5,}${LINE_CHAR}(?:${BLANK}+#[^\r\n]*|${BLANK}*)${END}`;
const MEMBER_ACCESS = String.raw`[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+${LITERAL_END}`;
const LAST_FIELD_REFERENCE = String.raw`[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)*${BLANK}*(?:\r?\n${BLANK}*)+\}`;
const LINE_LITERAL = String.raw`${DATA_LINE}(?!${QUOTED_ASSIGNMENT_START})${LINE_HEAD}(?!${MASK_LINE})(?:${LITERAL_QUOTED}|(?:(?<==)|(?!${MEMBER_ACCESS})(?!${LAST_FIELD_REFERENCE}))${LINE_BARE})`;
const RULES = [
  // Keep both GitHub forms: the shared short alphanumeric token and the legacy substring form with underscores.
  ['openai-style-key', /\bsk-[A-Za-z0-9_-]{16,}/], ['github-token', /(?:\bghp_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9_]{36})/], ['github-pat', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['google-key', /\bAIza[0-9A-Za-z_-]{30,}/], ['slack-token', /xox[abprs]-[A-Za-z0-9-]{10,}/], ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['bearer-token', /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/i], ['private-key-block', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/],
  ['named-credential-assignment', new RegExp(String.raw`${ASSIGNMENT_HEAD}${ASSIGNMENT_VALUE}`)],
  ['quoted-credential-assignment', new RegExp(String.raw`${QUOTED_NAMES}[ \t]*=[ \t]*(?!${MASK_LINE})['"][^'"]{8,}['"]`)],
  ['credential-assignment-or-header', new RegExp(String.raw`(?:${NEW_ASSIGNMENT}|${OTHER_LITERAL}|${LINE_LITERAL})`)],
  ['key-block', /-----BEGIN (?:RSA|EC|OPENSSH|DSA|PGP|ENCRYPTED|PRIVATE) KEY-----/],
  // These legacy token forms match inside a word as well as at its boundary.
  ['gitlab-token', /glpat-[A-Za-z0-9-]{20}/], ['stripe-live-key', /sk_live_[0-9a-zA-Z]{24}/],
];
const PATTERNS = RULES.map(([, pattern]) => pattern);
const textOf = value => (typeof value === 'string' ? value : JSON.stringify(value));
function secretIn(value) {
  const text = textOf(value);
  return PATTERNS.some(pattern => pattern.test(text));
}
// The label of the first rule that matches, else null; the matched text is never returned.
function secretKind(value) {
  const text = textOf(value);
  const hit = RULES.find(([, pattern]) => pattern.test(text));
  return hit ? hit[0] : null;
}
// RULES is the one list: a scanner with its own reading loop (a chunked file scan) takes these patterns, never a copy.
module.exports = { secretIn, secretKind, RULES };

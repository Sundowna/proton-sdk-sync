import { splitExtension } from './paths';

export type BothCreatedMerge =
    | { merged: true; text: string; reason: 'one-empty' | 'prefix' | 'identical' }
    | { merged: false; reason: 'not-markdown' | 'frontmatter-mismatch' | 'not-prefix' | 'binary' };

/**
 * The safe subset of a both-created conflict: two notes that appeared
 * independently at the same path, where one only adds lines at the end of the
 * other. That is the daily note shape — the same template and frontmatter on
 * both devices, with one side having written more of the day.
 *
 * This is a containment check, not a merge: the shorter body must appear line
 * for line at the start of the longer one, so taking the longer file verbatim
 * loses nothing. Anything else (different frontmatter, edits in the middle,
 * divergent additions) is refused and the caller keeps both copies.
 *
 * No size limit here: the resolver already declines oversized files through
 * `isMergeable` before downloading anything, and importing that limit would
 * cycle back into `conflicts.ts`.
 */
export function mergeBothCreated(path: string, localText: string, remoteText: string): BothCreatedMerge {
    if (splitExtension(path).extension.toLowerCase() !== '.md') {
        return { merged: false, reason: 'not-markdown' };
    }
    if (localText.includes('\0') || remoteText.includes('\0')) {
        return { merged: false, reason: 'binary' };
    }
    if (localText === remoteText) {
        return { merged: true, text: localText, reason: 'identical' };
    }

    const local = splitFrontmatter(localText);
    const remote = splitFrontmatter(remoteText);
    if (local.hasFrontmatter !== remote.hasFrontmatter || local.block !== remote.block) {
        return { merged: false, reason: 'frontmatter-mismatch' };
    }

    if (normalizeLines(local.body) === normalizeLines(remote.body)) {
        // Same lines after line-ending normalization; only bytes the
        // normalization smooths over (CRLF, trailing spaces in frontmatter)
        // differ, so either side holds the same note.
        return { merged: true, text: localText, reason: 'identical' };
    }
    const localIsPrefix = isLinePrefix(remote.body, local.body);
    const remoteIsPrefix = isLinePrefix(local.body, remote.body);
    if (!localIsPrefix && !remoteIsPrefix) {
        return { merged: false, reason: 'not-prefix' };
    }
    // One direction holds (both when a side is empty). The longer body wins;
    // its whole file is taken verbatim, so its own line endings survive.
    const takeRemote = normalizeLines(remote.body).length > normalizeLines(local.body).length;
    const shorterEmpty = takeRemote ? local.body === '' : remote.body === '';
    return {
        merged: true,
        text: takeRemote ? remoteText : localText,
        reason: shorterEmpty ? 'one-empty' : 'prefix',
    };
}

/**
 * Whether `haystack` opens with all of `needle`, ending at a line boundary:
 * the prefix either covers whole lines or stops exactly where a line ends. A
 * bare string prefix is not enough — `abc` is not a prefix of `abcdef`.
 */
function isLinePrefix(haystack: string, needle: string): boolean {
    const hay = normalizeLines(haystack);
    const pre = normalizeLines(needle);
    return (
        hay.startsWith(pre) && (pre === '' || pre.endsWith('\n') || hay[pre.length] === '\n')
    );
}

/** CRLF and CR normalized to LF, so endings never decide a comparison. */
function normalizeLines(text: string): string {
    return text.replace(/\r\n|\r/g, '\n');
}

type SplitNote = {
    hasFrontmatter: boolean;
    /** The frontmatter block normalized for comparison (LF, no trailing spaces). */
    block: string;
    /** Everything after the closing delimiter, in its original bytes. */
    body: string;
};

/**
 * Splits off a leading `---` frontmatter block. Only a note whose very first
 * line is `---` has one, and only up to a closing `---` line; a note that
 * merely opens with a horizontal rule has no closing delimiter and is treated
 * as having no frontmatter at all.
 */
function splitFrontmatter(text: string): SplitNote {
    const noFrontmatter = (): SplitNote => ({
        hasFrontmatter: false,
        block: '',
        body: text,
    });
    const lines = text.split(/\r\n|\n|\r/);
    if (stripTrailing(lines[0] ?? '') !== '---') {
        return noFrontmatter();
    }
    const closing = lines.findIndex((line, index) => index > 0 && stripTrailing(line) === '---');
    if (closing === -1) {
        return noFrontmatter();
    }
    const block = lines
        .slice(0, closing + 1)
        .map(stripTrailing)
        .join('\n');
    // The body starts after the closing line's own line break. Counting line
    // breaks in the raw text keeps this on bytes rather than on the
    // normalized split, so CRLF bodies keep their endings for the winner.
    const breaks = rawLineBreaks(text, closing + 1);
    const body = breaks === null ? '' : text.slice(breaks);
    return { hasFrontmatter: true, block, body };
}

/** Offset just past the `count`-th line break in `text`, or null when absent. */
function rawLineBreaks(text: string, count: number): number | null {
    let seen = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '\r' && text[i + 1] === '\n') {
            i++;
            seen++;
        } else if (char === '\n' || char === '\r') {
            seen++;
        } else {
            continue;
        }
        if (seen === count) {
            return i + 1;
        }
    }
    return null;
}

function stripTrailing(line: string): string {
    return line.replace(/[ \t]+$/, '');
}

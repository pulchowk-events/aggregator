'use strict';

function expandUrlTemplate(value, baseUrl) {
    const expanded = value.replace(/\$\{([^}]+)\}/g, (match, expression) => {
        if (!baseUrl || !/^(?:[A-Z0-9_]+_)?(?:BASE_URL|ROOT_URL)$/.test(expression)) return match;
        return baseUrl;
    });
    if (expanded.includes('${')) return null;
    if (/^https?:\/\//i.test(expanded)) return expanded;
    if (baseUrl) {
        return `${baseUrl}${expanded.startsWith('?') || expanded.startsWith('&') ? `/${expanded}` : expanded}`;
    }
    return null;
}

function guessUrl(extractorSource) {
    const baseMatch = extractorSource.match(/(?:BASE_URL|ROOT_URL)\s*=\s*['"`]([^'"`\n]+)['"`]/);
    const baseUrl = baseMatch ? baseMatch[1] : null;

    let match = extractorSource.match(
        /[A-Z0-9_]*(?:LIST|CATEGORY|CAREER|JOB)[A-Z0-9_]*_URLS\s*=\s*\[\s*(['"`])([^'"`\n]+)\1/
    );
    if (match) {
        const url = expandUrlTemplate(match[2], baseUrl);
        if (url) return url;
    }

    match = extractorSource.match(/(?:LIST_URL|CATEGORY_URL|_URL)\s*=\s*`([^`]+)`/);
    if (match) {
        const url = expandUrlTemplate(match[1], baseUrl);
        if (url) return url;
    }

    match = extractorSource.match(/(?:LIST_URL|CATEGORY_URL|_URL)\s*=\s*['"`](https?:\/\/[^'"`\n]+)['"`]/);
    if (match) return match[1];

    match = extractorSource.match(/path\s*:\s*['"`](https?:\/\/[^'"`\n]+)['"`]/);
    if (match) return match[1];

    return baseUrl;
}

module.exports = { guessUrl };

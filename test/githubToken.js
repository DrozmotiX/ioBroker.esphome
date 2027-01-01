/**
 * Adds GITHUB_TOKEN to the requests for the GitHub API, so CI does not hit the limit of 60 anonymous requests per hour
 * and IP address. Preloaded into the adapter process by test/integration.js.
 *
 * It lives here and not in the adapter: process.env belongs to the host process in compact mode (repo checker E5049).
 */
const token = process.env.GITHUB_TOKEN?.trim();

if (token) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== 'https://api.github.com') {
            return originalFetch(input, init);
        }
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set('Authorization', `Bearer ${token}`);
        return originalFetch(input, { ...init, headers });
    };
}

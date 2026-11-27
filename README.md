# KeenKit Headers

Add, change, or remove HTTP request and response headers in Chrome and Microsoft Edge. Save rules in named profiles, review the destinations and request types before applying a profile, and pause modifications from the toolbar.

KeenKit Headers is for developers who need to reproduce an API or site behavior without changing a server. Profiles make those changes repeatable, and the review step makes it easier to see where a header will go before the browser sends it.

For availability, see https://keenkit.app/headers/.

## Permissions

| Permission | Why it is used |
| --- | --- |
| `declarativeNetRequestWithHostAccess` | Installs the reviewed header rules for the sites you grant access to. |
| `storage` | Saves profiles, settings, and session rule status on your device. |
| Optional HTTP and HTTPS site access | Applies rules to the destinations and requesting sites shown in the review. |

## Privacy

Profiles and settings stay in local browser storage. On matching requests, the browser sends configured request headers to the destination server. Full backups include plaintext header values. Redacted backups omit those values. The extension makes no network requests of its own and has no analytics. [Privacy policy](https://keenkit.app/headers/privacy)

## Build and test

The checked-in extension files are ready to load. In Chrome or Edge, open the browser’s extensions page, enable developer mode, choose **Load unpacked**, and select `extension/`.

Pack with Python 3.11 or later. The ZIP is written to `dist/`.

```sh
python3 scripts/pack.py extension
```

Run the unit tests with Node.js 24. They require no npm dependencies.

```sh
npm run test:unit
```

For the headless Chromium end-to-end tests, install the development dependency and browser once. Run the suite with `DISPLAY` unset. The fixture servers use OpenSSL.

```sh
npm install
npx playwright install chromium
npm run test:e2e
```

Manual browser check: review the native site-access prompt and confirm the requested scope.

## Verify a store package

Check out the source for the version shown in your installed extension. Give the verifier a downloaded store package or a locally built ZIP.

```sh
python3 scripts/verify_package.py /path/to/package.crx extension
```

The script reads ZIP, CRX2, CRX3, and XPI payloads. It compares the SHA-256 of every extension file and reports missing, extra, and changed files. It lists any recognized store-generated signing metadata it skips. Package signature validation is a separate check performed by the browser.

## License and security

[MIT License](LICENSE). Report security issues privately to support@keenkit.app. See [Security](SECURITY.md).

Written and reviewed by AI agents (OpenAI Codex and Anthropic Claude); every release passes an adversarial review.

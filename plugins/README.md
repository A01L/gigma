# Plugin catalogue

`catalog.json` is the list Gigma shows in Settings → Plugins → Catalogue. The app reads it from this repository
(`main` branch) only when the user presses "Load catalogue", and installs a plugin only after its package matches the
SHA-256 written here.

## Listing a plugin

1. Pack the plugin and print its entry:

   ```
   node scripts/pack-plugins.mjs path/to/my-plugin out --catalog https://github.com/<owner>/<repo>/releases/download/<tag>
   ```

2. Upload `out/<id>.gplug` to the place the address points at (for example the assets of a GitHub release).
3. Add the printed entry to `plugins` in `catalog.json` and open a pull request.

## Entry format

| field | |
| --- | --- |
| `id` | the `id` of the plugin's `manifest.json`; the package must contain exactly this plugin |
| `name`, `version`, `description`, `author` | shown in the list; a higher `version` than the installed one offers an update |
| `download` | `https` address of the `.gplug` file (it may be relative to `catalog.json`) |
| `sha256` | SHA-256 of the package, hex. A download that does not match is not installed |
| `size` | bytes, optional |
| `permissions` | the `permissions` of the manifest; `network` is shown as "Internet access" before installing |
| `icon` | optional, a small picture as a `data:image/...` URL |
| `homepage` | optional, `https` |

Changing a published package means changing its `version` and `sha256` here: the app refuses a package whose checksum
differs from the catalogue.

# Messenger

This project was generated using [Angular CLI](https://github.com/angular/angular-cli) version 19.2.27.

## Development server

To start a local development server, run:

```bash
ng serve
```

Once the server is running, open your browser and navigate to `http://localhost:4200/`. The application will automatically reload whenever you modify any of the source files.

## Dev server

`npm start` serves on port 4300 (the gateway owns 4200) and proxies `/api`, `/ws` and `/objects` to the gateway on `http://localhost:4200` via `proxy.conf.json`, so the browser stays same-origin and no CORS is involved.

- The compose stack must be up.
- Open `http://localhost:4300`.
- `http://localhost:4300` and `http://127.0.0.1:4300` must be listed in `ALLOWED_ORIGINS` in `src/api/.env`.

## Code scaffolding

Angular CLI includes powerful code scaffolding tools. To generate a new component, run:

```bash
ng generate component component-name
```

For a complete list of available schematics (such as `components`, `directives`, or `pipes`), run:

```bash
ng generate --help
```

## Building

To build the project run:

```bash
ng build
```

This will compile your project and store the build artifacts in the `dist/` directory. By default, the production build optimizes your application for performance and speed.

## Running unit tests

To execute unit tests with the [Karma](https://karma-runner.github.io) test runner, use the following command:

```bash
ng test
```

## Running end-to-end tests

For end-to-end (e2e) testing, run:

```bash
ng e2e
```

Angular CLI does not come with an end-to-end testing framework by default. You can choose one that suits your needs.

## Additional Resources

For more information on using the Angular CLI, including detailed command references, visit the [Angular CLI Overview and Command Reference](https://angular.dev/tools/cli) page.

## Third-party assets

Emoji graphics are [Twemoji](https://github.com/jdecked/twemoji) by Twitter, Inc and other
contributors, licensed under [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/). The SVGs
are copied from the `@twemoji/svg` npm package into `public/assets/emoji/` by
`scripts/copy-emoji.mjs` and served from this app's own origin — see that script for why. The composer's text box, which
cannot hold images, uses the matching COLR font from `twemoji-colr-font` (MIT/CC-BY 4.0),
vendored as `public/fonts/twemoji.woff2`.

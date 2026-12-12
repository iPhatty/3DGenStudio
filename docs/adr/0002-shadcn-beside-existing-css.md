# shadcn/ui sits beside the hand-written CSS, prefixed and without Preflight

The app's look comes from ~60 hand-written CSS files built on its own reset and design tokens. shadcn/ui (Radix + Tailwind v4) was added for ready-made behaviour, starting with Dialog (#24), without changing how anything already looks. So Tailwind loads only its theme and utilities layers (no Preflight), every utility carries a `tw:` prefix (`tw:flex`, `tw:sr-only`, set in `components.json` and `cn()`), and shadcn's colour variables are mapped onto the existing tokens rather than replacing them. `--background`, `--primary` and `--secondary` keep this app's meaning; `--secondary` is purple here, not shadcn's grey.

## Considered Options

- **Unprefixed utilities scanning all of `src/`.** The scanner turned plain class names the app already uses (`hidden`, `container`, `border`, `grid`, `shadow`, ...) into utilities that would restyle those elements.
- **Unprefixed utilities, scanning only `src/components/ui`.** Safe today, but app code could never use a utility class without silently getting nothing.

## Consequences

- `npx shadcn add <component>` writes prefixed classes. `components.json` still names lucide as the icon library because shadcn requires one; swap any generated `lucide-react` icon for a Material Symbol rather than installing lucide.
- `src/components/ui/dialog.jsx` is customised (no close on outside click, content inside the overlay, no default look, focus returned to the opener). Don't regenerate it with `shadcn add dialog`.
- Generated components arrive with shadcn's default utilities. Anything placed where it must match the existing UI needs those stripped or overridden.

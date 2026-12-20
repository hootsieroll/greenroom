# Python for a TypeScript developer

A living guide tied to the code in this folder. Each section maps a Python idea to the
TypeScript/Node idea you already know, then points at a real line in this package.
Run every command from `agents/ingest/`.

## 1. The toolchain at a glance

| You know (TS/Node) | Here (Python) | Notes |
| --- | --- | --- |
| nvm / `.nvmrc` | `uv python install 3.12` / `.python-version` | uv downloads and pins the interpreter too |
| pnpm | uv | `uv add pkg` ≈ `pnpm add pkg`; `uv sync` ≈ `pnpm install` |
| `package.json` | `pyproject.toml` | metadata, deps, *and* tool config (ESLint/tsconfig/vitest all in one file) |
| `pnpm-lock.yaml` | `uv.lock` | commit it |
| `node_modules/` | `.venv/` | a *virtual environment*: a private Python + its installed packages |
| `pnpm exec x` / `npx x` | `uv run x` | runs `x` inside `.venv`, syncing first if needed |
| ESLint + Prettier | ruff (`ruff check`, `ruff format`) | one fast tool for both |
| `tsc --noEmit` | pyright | types are checked by a separate tool; Python itself ignores them at runtime |
| Vitest | pytest | |
| zod | pydantic | see section 6 |

**Why a `package.json` here?** Only so Turborepo can run `codegen`/`test`/`lint` in this
folder in the right order with the TS packages. It has no dependencies; every script just
calls `uv run ...` (see [package.json](package.json)).

### Commands

```bash
uv sync                          # install everything in pyproject.toml + uv.lock into .venv
uv run python scripts/codegen.py # JSON Schema -> pydantic models   (pnpm codegen)
uv run pytest                    # tests                            (pnpm test)
uv run ruff check                # lint                             (pnpm lint, part 1)
uv run ruff format --check       # formatting check                 (pnpm lint, part 2)
uv run ruff check --fix && uv run ruff format   # auto-fix          (pnpm format)
uv run pyright                   # type check                       (pnpm typecheck)
uv run python                    # a REPL with the project importable, like `node`
```

`uv run pytest -k venue -v` runs only tests whose id contains "venue", verbosely
(≈ `vitest -t venue`).

## 2. `pyproject.toml` vs `package.json`

Open [pyproject.toml](pyproject.toml):

- `[project]` ≈ the top of `package.json` (`name`, `version`, `description`, `dependencies`).
  `requires-python = ">=3.12,<3.13"` ≈ `"engines": { "node": "22.x" }`, but enforced.
- `[dependency-groups] dev = [...]` ≈ `devDependencies`.
- `[build-system]` says how to build a wheel (Python's tarball). Rarely touched.
- `[tool.ruff]`, `[tool.pyright]`, `[tool.pytest.ini_options]` replace `eslint.config.js`,
  `tsconfig.json` and `vitest.config.ts`. TOML is just a nicer INI: `[a.b]` is a nested object.

Version specifiers: `pydantic>=2.14` is a floor, like `^2.14` without the ceiling. The exact
version actually installed is in `uv.lock`.

## 3. `.venv` vs `node_modules`

Node looks for `node_modules` by walking up from the importing file. Python has no such
walk: it imports from whichever interpreter is running. A virtualenv (`.venv/`) is a small
folder with its own `python` and `site-packages/` (≈ `node_modules`). `uv run` uses it for
you, so you never need to "activate" it. If you prefer, `source .venv/bin/activate` puts
it on your `PATH` for the shell session (`deactivate` to undo).

## 4. The `src` layout, packages and imports

```
src/greenroom_ingest/          # the importable package (name uses _, the project name uses -)
  __init__.py                  # marks the folder as a package; runs on `import greenroom_ingest`
  contracts/                   # GENERATED pydantic models (one module per schema)
    __init__.py                #   re-exports them, like an index.ts barrel
    event_candidate.py
tests/test_contracts.py
scripts/codegen.py
```

- A **module** is one `.py` file; a **package** is a folder with `__init__.py`. The
  `__init__.py` is roughly `index.ts`: whatever it defines or imports is what
  `import greenroom_ingest.contracts` exposes.
- `uv sync` installs this project into `.venv` in *editable* mode (≈ a `workspace:` link),
  so `import greenroom_ingest` works from tests and scripts without relative-path hacks.
  The `src/` folder stops you from accidentally importing the un-installed copy.
- Imports:
  - `import json` imports a whole module (here a standard-library one, like a `node:` built-in); use it as `json.loads(...)`.
  - `from pathlib import Path` ≈ `import { Path } from "pathlib"`.
  - `from .event_candidate import EventCandidate` (leading dot) is a relative import inside
    a package, like `from "./event-candidate"`. See the generated `contracts/__init__.py`.
- `__all__ = [...]` lists the public names, a bit like explicit `export { ... }`.
- `if __name__ == "__main__":` at the bottom of [scripts/codegen.py](scripts/codegen.py) runs
  only when the file is executed directly, not when imported (≈ `require.main === module`).

## 5. Type hints vs TypeScript types

```python
def module_name(schema_file: Path) -> str: ...          # (schemaFile: Path): string
models: dict[str, tuple[str, str]] = {}                  # Record<string, [string, string]>
def load_models() -> dict[str, type[BaseModel]] | None:  # ... | null
```

- Hints are **not enforced at runtime**. Python runs badly typed code happily; pyright
  (configured `strict` in `pyproject.toml`) is what catches mistakes, just like `tsc`.
- `None` ≈ `null`/`undefined` (Python has only one). `X | None` ≈ `X | null`.
- `list[str]`, `dict[str, int]`, `tuple[str, int]` ≈ `string[]`, `Record<string, number>`,
  `[string, number]`. `type[BaseModel]` ≈ `typeof BaseModel` (the class, not an instance).
- `Any` exists and behaves like TS `any`. `json.loads` returns `Any`, like `JSON.parse`.
- `Literal["headliner", "support"]` ≈ the union `"headliner" | "support"`.
- Narrowing works like TS: after `if model is None: pytest.fail(...)`, pyright knows
  `model` is not `None` (see [tests/test_contracts.py](tests/test_contracts.py)).
  `assert x is not None` is the quick equivalent of TS's `x!`, but it also checks at runtime.
- A `NamedTuple` (the `Case` class in the test) is a typed, immutable record.

## 6. pydantic vs zod

| zod | pydantic v2 |
| --- | --- |
| `const Venue = z.object({...})` | `class Venue(BaseModel): ...` (fields are class attributes with hints) |
| `type Venue = z.infer<typeof Venue>` | not needed: the class *is* the type |
| `Venue.parse(data)` | `Venue.model_validate(data)` (data already in Python types; see strict mode below) |
| `Venue.parse(JSON.parse(text))` | `Venue.model_validate_json(text)` (use this for wire data) |
| `Venue.safeParse(data)` | `try: ... except ValidationError as e:` |
| `ZodError` | `pydantic.ValidationError` (`e.errors()` lists each problem) |
| `z.string().min(1)` | `Annotated[str, Field(min_length=1)]` |
| `.optional()` | `X \| None = None` (a default makes the field optional) |
| `z.enum(["a","b"])` | `Literal["a", "b"]` (our choice) or an `Enum` class |
| `z.strictObject` | `model_config = ConfigDict(extra="forbid")` |
| `JSON.stringify(obj)` | `obj.model_dump_json(by_alias=True)` |

Our models come from codegen (ADR-005). Open
`src/greenroom_ingest/contracts/event_candidate.py` next to this list:

- **One class per schema file.** The schemas `$ref` each other, so `EventCandidate` imports
  `candidate_source`, `performer` and so on (`from . import performer`: a relative import).
- **Every model extends `ContractModel`** ([base.py](src/greenroom_ingest/base.py), hand
  written). It is the one place for settings shared by all models.
- **snake_case attributes, camelCase on the wire.** `starts_at` carries `Field(alias="startsAt")`.
  Reading uses the alias, and `serialize_by_alias=True` makes `model_dump()` and
  `model_dump_json()` write camelCase too, so there is no `by_alias=True` to forget.
- **Optional fields** are `X | None = None`; zod's `.optional()` becomes "may be missing".
  Dumping writes missing ones as `null`, which the TS side would reject (it has no nulls),
  so use `model_dump_json(exclude_none=True)` when sending.
- **`Field` constraints.** `min_length`, `max_length`, `ge`/`le` are `Field(...)` arguments inside
  `Annotated[...]` (≈ `z.string().min(1).max(256)`).
- **Enums are `Literal[...]`**, a string union like in TS. `Literal["headliner", "support"]`.
- **`extra="forbid"`** on ingest-side models (≈ `z.strictObject`): unknown keys are errors.
  The public `Event`/`Venue` leave it off, so unknown keys are ignored (≈ plain `z.object`).
- **`AwareDatetime` / `HttpUrl`**: a date-time must have a UTC offset, and URLs must be
  http(s). `codegen.py` rewrites those schema fields before generating, since pydantic
  ignores a regex `pattern` on these types.

### Strict mode, and why we validate from JSON text

zod never converts types: `"0.9"` is not a number. pydantic's default ("lax") mode does
convert it, so we turn on `strict=True` in `ContractModel`. Strict mode has one surprise:

```python
from greenroom_ingest.contracts import Venue

text = '{"id": "v1", ..., "updatedAt": "2026-12-06T12:00:00Z"}'
Venue.model_validate_json(text)           # OK: pydantic parses the JSON itself
Venue.model_validate(json.loads(text))    # ValidationError: a Python str is not a datetime
```

A JSON string is *allowed* to mean a date-time, but a Python `str` is not a `datetime` object,
and strict mode refuses to guess. So for data that came over the wire, use
**`model_validate_json(text)`** (≈ `schema.parse(JSON.parse(text))`, in one step and faster).
Use `model_validate(dict)` only when the values are already real Python types.

## 7. `pathlib`: paths as objects

```python
ROOT = Path(__file__).resolve().parent.parent   # dirname(dirname(abs path of this file))
SCHEMA_DIR = ROOT.parent.parent / "packages" / "contracts" / "schema"   # `/` joins
sorted(SCHEMA_DIR.glob("*.schema.json"))        # glob, then sort for a stable order
schema_file.read_text(encoding="utf-8")         # fs.readFileSync(p, "utf8")
schema_file.name, schema_file.stem, schema_file.parent   # basename, name w/o ext, dirname
```

Always resolve paths from `__file__`, never from the current working directory, so a
script works no matter where it's launched from (the test does this for `FIXTURES_DIR`).

## 8. Comprehensions

A comprehension is `map` + `filter` as syntax:

```python
[f'    "{stem}": {cls},' for stem, (_mod, cls) in models.items()]   # entries.map(...)
[n for n in names if n.startswith("E")]                            # names.filter(...)
{p.stem: p for p in paths}                                         # dict comprehension
```

Several `for`s nest left to right (the first is the outer loop). `collect_cases()` in the
test uses three to walk `schema dir → valid/invalid → file`, a `flatMap` chain in TS.
`(c for c in xs)` with round brackets is a lazy *generator*, like an iterator.

## 9. f-strings, `*` spreading and unpacking

- `f"{schema_file.name}: missing a string 'title'"` ≈ a template literal. Any expression
  works inside `{}`; `f"{x!r}"` shows the `repr` (debug form), `f"{n:.2f}"` formats.
- `*CODEGEN_FLAGS` inside a list spreads it, like `...flags`. `**d` spreads a dict.
- `for stem, (mod, cls) in models.items():` destructures, like `for (const [stem, [mod, cls]] of ...)`.
- A leading `_` (`_mod`) means "intentionally unused", like `_` in TS.

## 10. `with`: guaranteed cleanup

```python
with case.path.open(encoding="utf-8") as f:   # file is closed when the block ends,
    data = json.load(f)                        # even if json.load raises
```

`with` calls setup/teardown hooks on an object (a *context manager*): try/finally with
the boilerplate removed, close to TS 5.2's `using`. `pytest.raises(ValidationError)` is
also a context manager: it fails the test unless the block raises that error.

## 11. Decorators

`@something` above a function passes the function to `something` and uses what comes back.
In the test:

```python
@pytest.mark.skipif(MODELS is None, reason="no generated models yet: run `pnpm codegen`")
@pytest.mark.parametrize("case", CASES, ids=case_id)
def test_fixture(case: Case) -> None: ...
```

`parametrize` generates one test per fixture file (≈ `test.each(CASES)`) and `ids=case_id`
gives each a readable name such as `event-candidate/invalid/naive-start`. `skipif` marks
the whole set as skipped, with a reason, when there is nothing to test yet.

pytest discovers tests by name: files `test_*.py`, functions `test_*`. Plain `assert` is the
assertion library; on failure pytest shows both sides (no `expect(...).toBe(...)` needed).

## 12. Errors and exits

- `raise SystemExit("message")` prints to stderr and exits with code 1; `sys.exit(code)`
  ≈ `process.exit(code)`.
- `subprocess.run([...], check=True)` ≈ `execFileSync` that throws on a non-zero exit.
- Catch by type: `except ModuleNotFoundError:` (≈ `catch (e) { if (!(e instanceof X)) throw e }`).

## 13. Dataclasses: plain typed records

pydantic is for data that crosses a boundary and must be validated. For our own in-memory
records we use the standard library's `@dataclass`, which writes the constructor for you:

```python
@dataclass(frozen=True)
class FetchResult:            # ≈ type FetchResult = Readonly<{ url: string; status: number; ... }>
    url: str
    status: int
    body: bytes
    from_cache: bool = False  # a default makes the argument optional
```

- `FetchResult(url, 200, b"...")` builds one; fields can also be passed by name.
- `frozen=True` ≈ `Readonly<...>`: assigning to a field raises. `replace(obj, field=new)`
  (from `dataclasses`) returns a changed copy, like `{ ...obj, field: new }`. See
  `settings_from_env()` in [config.py](src/greenroom_ingest/config.py).
- A mutable default needs `field(default_factory=list)`; `= []` would share one list across
  every instance (a classic Python trap). See `ParsedEvent` in
  [structured.py](src/greenroom_ingest/structured.py).
- No validation happens. If the data came from outside, use pydantic instead.

## 14. `Protocol`: interfaces by shape

TypeScript is structurally typed: anything with the right methods fits an interface. Python's
`Protocol` gives pyright the same rule:

```python
class Fetcher(Protocol):                       # interface Fetcher {
    async def fetch(self, url: str) -> FetchResult: ...   #   fetch(url: string): Promise<FetchResult> }
```

`PoliteFetcher` never says it implements `Fetcher`; it just has a matching `fetch`, so it
fits. Tests pass a tiny `DictFetcher` with the same method and no network. The specialist,
snapshot store, browser and model extractor are all `Protocol`s, which is how the whole
pipeline runs offline in `tests/` and `evals/`. The `...` body means "no implementation here".

## 15. `async`/`await` and asyncio

Same keywords, same idea as JS, with two differences:

1. **Nothing runs until you await it.** Calling an `async def` returns a *coroutine*, a paused
   function. In JS a Promise starts immediately; in Python, `fetch(url)` alone does nothing.
2. **There's no event loop until you start one.** `asyncio.run(main())` in
   [cli.py](src/greenroom_ingest/cli.py) creates the loop, runs `main` and closes it (Node
   always has a loop running).

| JS | asyncio |
| --- | --- |
| `await Promise.all([a(), b()])` | `await asyncio.gather(a(), b())` |
| `p-limit(3)` | `sem = asyncio.Semaphore(3)` then `async with sem: ...` |
| a mutex (`async-mutex`) | `asyncio.Lock()`: `async with lock: ...` |
| `setTimeout` promise | `await asyncio.sleep(seconds)` |

The orchestrator runs sources with `gather` under a `Semaphore` (at most 3 at once), and
[fetch.py](src/greenroom_ingest/fetch.py) keeps one `Lock` per host so two pages from the
same site are never fetched at the same time, with a delay between them.

`async with` is the async form of `with` (section 10): `async with Client(server) as client:`
connects, and disconnects when the block ends.

Tests: `@pytest.mark.anyio` on an `async def test_...` lets pytest await it. The
`anyio_backend` fixture in [tests/conftest.py](tests/conftest.py) picks asyncio.

## 16. More decorators: `@property`, `@cache`, `@tool`

- `@property` makes a method read like a field: `result.text` instead of `result.text()`
  (≈ a TS `get text()`). See `FetchResult.text`.
- `@cache` (from `functools`) memoizes a function: the first call runs, later calls with the
  same arguments return the saved result. `load_seed_venues()` in
  [seed.py](src/greenroom_ingest/seed.py) runs Node only once per process.
- `@tool` (from Strands) reads a function's type hints and docstring and turns it into a
  tool the model can call. See `run_specialist` in
  [orchestrator.py](src/greenroom_ingest/orchestrator.py).

## 17. Generics, `TypeVar` and `Callable`

```python
OutT = TypeVar("OutT", bound=BaseModel)        # <OutT extends BaseModel>
async def _call(self, name: str, args: BaseModel, out: type[OutT]) -> OutT: ...
Saver = Callable[[FetchResult], str]           # type Saver = (page: FetchResult) => string
```

`TypeVar` declares a type parameter; `bound=` is TS's `extends`. In
[tools_client.py](src/greenroom_ingest/tools_client.py) one `_call` validates any tool's
output into the right model type. `Callable[[args], result]` is a function type.

`cast("S3Client", value)` ≈ `value as S3Client`: it only informs the type checker and does
nothing at runtime. `if TYPE_CHECKING:` imports a module for type hints only (≈
`import type`), so the runtime never loads it.

## 18. `try` / `except` / `else` / `finally`

```python
try:
    page = await self._fetcher.fetch(url)
except RobotsDisallowed:          # catch (e) { if (e instanceof RobotsDisallowed) ... }
    result.status = "blocked_by_robots"
    return result
except FetchBlocked:
    ...
else:                             # runs only if nothing was raised
    ...
finally:                          # always runs, like JS
    ...
```

Several `except` clauses replace `instanceof` chains, and errors you don't name keep
propagating. `raise X from err` keeps the original error as the cause (≈ `new X(msg, { cause: err })`).
Custom errors are just classes: `class FetchBlocked(FetchError): ...`.

## 19. Small idioms you'll see everywhere

- `next((e for e in events if e.title), None)` ≈ `events.find(e => e.title) ?? null`.
- `any(x > 0 for x in xs)` / `all(...)` ≈ `xs.some(...)` / `xs.every(...)`.
- Sets: `a & b` (intersection), `a | b` (union), `a - b` (difference). The eval matcher uses
  `&` to compare titles by shared words.
- `d.get("key", default)` ≈ `d.key ?? default` for dicts. `d.setdefault(k, v)` returns
  `d[k]`, first storing `v` if the key is missing.
- `enumerate(xs)` ≈ `xs.entries()`, and `zip(a, b)` pairs two lists.
- `x or y` returns `x` if it's truthy, else `y` (≈ `x || y`). Empty strings, lists and dicts
  are falsy, as is `0`.
- Slicing: `text[:24000]` ≈ `text.slice(0, 24000)`; `xs[i:i + 25]` is one batch of 25.

## 20. argparse: a CLI in the standard library

[cli.py](src/greenroom_ingest/cli.py) declares its flags with `argparse` (≈ commander or
yargs): `parser.add_argument("--dry-run", action="store_true")` makes a boolean flag, and
`action="append"` lets `--only` repeat. `parse_args()` returns an object with one attribute
per flag (`args.dry_run`; dashes become underscores). `[project.scripts]` in
`pyproject.toml` makes `uv run greenroom-ingest` call `main()` (≈ `"bin"` in package.json).

## 21. pytest fixtures

A fixture is a function pytest calls for you when a test names it as a parameter:

```python
@pytest.fixture
def anyio_backend() -> str:      # any test with an `anyio_backend` parameter gets "asyncio"
    return "asyncio"
```

Built-in fixtures help too: `tmp_path` is a fresh temporary folder per test (`test_fetch.py`
uses it for the disk cache). `conftest.py` is where shared fixtures live; pytest loads it
automatically (≈ a vitest `setupFiles` entry, but scoped to its folder).

`autouse=True` runs a fixture for every test in the file without naming it (≈ `beforeEach`).
pytest's built-in `monkeypatch` changes an environment variable or attribute and puts it back
afterwards (≈ `vi.stubEnv` / `vi.spyOn`). `test_settings.py` uses both.

`@pytest.mark.parametrize(("text", "expected"), [(..., ...), ...])` runs one test once per
tuple (≈ `it.each`). `test_schematron.py` uses it for dates and times, where each odd format
found on a real page becomes one more line.

## 22. Regular expressions and literal types

- `re.compile(r"\b(\d{1,2})")` ≈ `/\b(\d{1,2})/`. The `r` prefix means a raw string: backslashes
  stay as they are. Flags are arguments: `re.I` ≈ `/i`.
- `pattern.search(text)` ≈ `text.match(/.../)`: a match object or `None`. `m[0]` is the whole
  match, `m[1]` the first group. `pattern.finditer(text)` ≈ `text.matchAll(/.../g)`.
- `if found := pattern.search(text):` assigns and tests in one step (the "walrus" operator).
- `Literal["bedrock", "schematron"]` ≈ the union type `"bedrock" | "schematron"`. Unlike in
  TypeScript it still exists at run time: `get_args(ExtractorName)` gives the tuple of names,
  so `config.py` writes the list once and uses it for the type, the check and the CLI flag.
- `cast(ExtractorName, value)` ≈ `value as ExtractorName`: it checks nothing, so check first.

## 23. Generators that pause

A function with `yield` in it doesn't run when called. It returns a generator, which runs up to
the `yield`, hands over a value and waits there (≈ `function*`). Two places use that pause:

- `@asynccontextmanager` ([gateway.py](src/greenroom_ingest/gateway.py)): code before the `yield`
  runs when `async with` opens, the yielded value is what `as client` gets, and code after it runs
  on the way out, errors included.
- `SignedRequests.auth_flow`: the HTTP library runs it up to the `yield`, sends the request it
  was given, and could hand the response back in.

`subprocess.run([...], timeout=3600)` ([daily.py](src/greenroom_ingest/daily.py)) starts another
program and waits (≈ `spawnSync`). Passing a list, not one string, means no shell is involved, so
nothing in the arguments needs quoting.

## Try this

1. `uv run python` then:
   `from pathlib import Path; p = Path("scripts/codegen.py"); p.stem, p.suffix, p.parent`.
2. Once schemas exist, in the REPL:
   `from greenroom_ingest.contracts import EventCandidate; EventCandidate.model_json_schema()`
   prints pydantic's own view of the schema. Compare it with the zod-emitted one.
3. Make a candidate with a naive `startsAt` (no `Z`/offset) and call `model_validate_json` on it.
   Read `e.errors()` from the `ValidationError` and compare with a `ZodError`'s `issues`.
4. Break a type on purpose in `scripts/codegen.py` (e.g. `def module_name(schema_file: Path) -> int:`)
   and run `uv run pyright`. Then revert.
5. Rewrite `collect_cases()` with plain nested `for` loops and `cases.append(...)`. Which do
   you find easier to read?
6. `uv run greenroom-ingest --dry-run --no-model --only jack-of-the-wood --show-candidates`
   runs one venue end to end. Note the pause between requests: that's the per-host `Lock`
   and the site's `Crawl-delay`.
7. In `uv run python`, try `import asyncio` then `async def f(): print("ran")` and call
   `f()` without awaiting it. Nothing prints. Now try `asyncio.run(f())`.
8. In `uv run python`: `from datetime import date`, then
   `from greenroom_ingest.schematron import parse_shown_date`, then
   `parse_shown_date("Jan 3", date(2026, 12, 12))`. Why is the year 2027? Find a date format it
   can't read and add it to the `parametrize` list in `test_schematron.py`.
9. Add a field to `ParsedEvent` with a list default written as `= []` and run pyright and
   ruff. Read what they say, then revert.

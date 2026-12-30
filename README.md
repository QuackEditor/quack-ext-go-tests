![Go Tests icon](assets/go-tests.png)

# Go Tests

Run a Go package, a file or a single subtest from Quack. See failures first, jump to the assertion, fix it and run just the failures again.

![Go Tests shows nested shipping tests and a linked failure in Output](assets/go-tests-native-summary-2x.png)

Right-click a Go test file (`_test.go`) in the file tree or right-click its tab and choose **Run Test File**. You can leave another file active.

## Install

Use a local project and a Quack build with extension API 13.

1. Open **Settings → Extensions**, search for **Go Tests** (`quack.go-tests`) and choose **Install**.
2. Open the command palette with `Ctrl+Shift+P` and type **Go Tests**.
3. Choose a command and review the permissions the first time you use it in each project.

You can also run **Extensions: Install from Git** and paste `https://github.com/QuackEditor/quack-ext-go-tests.git`.

## Try a failing subtest

Use a Go toolchain with `go test -json -fullpath` on PATH. Open the module root. For a scratch project run `go mod init example.com/shop/cart` and save this as `shipping_test.go`.

```go
package cart

import "testing"

func Shipping(subtotal int) int {
    if subtotal > 5000 {
        return 0
    }
    return 450
}

func TestShipping(t *testing.T) {
    t.Run("free at threshold", func(t *testing.T) {
        if got := Shipping(5000); got != 0 {
            t.Errorf("shipping = %d, want 0", got)
        }
    })
}
```

1. Choose **Go Tests: Run Test File**. Expand the package if needed. The failure appears under `TestShipping`.
2. Click the entry in **Problems** to visit `t.Errorf`. Change `>` to `>=`.
3. Choose **Rerun Failed Tests** and **Save All and Run**. The subtest passes and its problem disappears.

## Commands

| Command | What it does |
| --- | --- |
| Run Test at Cursor | Run the enclosing test in the current saved file. |
| Run Test File | Run the tests declared in this file. |
| Rerun Failed Tests | Retry the failures from the most recent run. |
| Run All Tests | Run the entire project suite. |
| Run Again | Repeat the previous target even after moving the caret. |
| Run All with Race Detector | Run `go test -race` across the module on supported setups. |
| Open Test Results | Show the results sidebar. The status bar opens it too. |
| Show Output | Read the captured output in Quack. |
| Clear Results | Clear the last run, Problems and the status entry. |
| Reset Save Preference | Ask again when this project has unsaved changes. |

While Go runs, the sidebar shows the latest test activity, running totals and the 50 most recent results. The output panel shows elapsed time even during a quiet build. The grouped tree appears when the run finishes.

Use the buttons in the sidebar header to run all tests, a file or the test at the cursor. Hover for labels. More actions appear under **…**. Expand files and suites to see individual tests. The first failing branch opens automatically. Click a test or subtest to jump to its Go function. Use the arrow beside a test to expand its subtests. Right-click a result for **Show Details** in **Output** or **Run This Test**. If the file is unknown, clicking shows details. Click the summary to return to the report. Choose **Log** in the channel menu to follow the live transcript. Click a linked failure location to jump to the assertion. Use **Extensions: Cancel Running Commands** to stop a run.

## Drafts and permissions

Quack asks once per project to read open documents and project files and to run the [declared commands](quack.json). The executable and flags are fixed. Quack checks project paths and escapes test names. Tests and their dependencies run with your user permissions. Only allow trusted projects. A change of repository or permissions requires approval again.

With unsaved files, **Save All and Run** writes every named draft first, including unrelated changes. **Run Saved Files** leaves drafts alone. **Cancel** starts nothing. Untitled tabs stay untouched. An “Always” choice applies only to this runner in this project. A failed save stops the run.

If the saved file differs at the cursor or the runner cannot identify a unique target, it offers a wider scope or cancellation. Check the offered scope before accepting. A command has ten minutes. Quack streams results while retaining up to 1 MiB of recent log output. Older hosts return only the first 1 MiB when Go exits. Very large runs can show **Incomplete results**. Narrow the scope to see the rest.

## Go behavior and troubleshooting

- **Run Test File** discovers top-level tests, examples and fuzz seeds in the saved `_test.go` file. It filters names with `-run` inside the package so adjacent helpers and source files still compile. Project runs use a bounded search for test declarations. When a file cannot be identified, the test stays under its package. **Run All Tests** uses `go test -json -fullpath ./...`.
- **Run Test at Cursor** follows literal `t.Run` names, normalizes spaces and anchors slash-separated components. Computed or uncertain names can require a wider parent or file run. Go still executes parent setup. This command does not start a fuzzing campaign.
- **Missing package or no results?** Open the module containing `go.mod` and check build constraints. A renamed or filtered test can yield no results. A build failure without an exact test name offers a wider retry. Workspace and nested module paths can require opening the module directly.
- **Race detector unavailable?** Check `go test -race ./...` in a terminal with the required platform toolchain and cgo enabled. **Show Output** includes build messages and test logs from Go’s JSON events.

## Develop

Clone the repository and choose **Extensions: Load Folder** to try local changes. From this checkout, with Bun and Quack’s `quack-ext` on your PATH, run the following commands.

```sh
bun install --frozen-lockfile
quack-ext types .
quack-ext check . --json
quack-ext test . --json
```

Check that `types` says `passed`. Use **Extensions: Reload** after changing the manifest or source. The tests use Quack’s fake editor. Repeat the walkthrough above in a scratch project to check the actual tools and UI.

Created from [QuackEditor/quack-ext-template](https://github.com/QuackEditor/quack-ext-template). [MIT license](LICENSE).

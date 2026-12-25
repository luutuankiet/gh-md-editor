# Clearer words in Pick by rule

The rule line now says what a rule will do before you add it, and it stays where it is when you clear your picks.

## Changed

- **A rule that finds nothing says so.** While you type, the line shows `0 exercises` and what the rule means. Before, it stayed silent, as if you were still typing.
- **The suggestions explain the comma and the space.** After a name, `,` says `only what is also in` and `space` says `or`. So `Git,SQL` takes only what is in both, and `Git SQL` takes what is in either.
- **The number on a suggestion counts your whole rule.** It is what `Add` would take after you choose that suggestion. Before, it counted the name on its own, also in the middle of a longer rule.
- **A `Tab` label on the suggestion that Tab takes.** It replaces a thin grey bar. Enter still adds the rule as you typed it.
- **Hide done says which exercises it hides.** For example, `Hide done hides 2 of the 4 this rule takes and the 2 left out.` `Show` brings them back.
- **`focus select` refuses an unknown name behind `--exclude`.** It says which name matches nothing and how to fix it, and exits with 2. Before, it left nothing out and gave you the longer list.
- **`focus select` offers the name you probably meant.** `gh-md-editor focus select relase` asks `Did you mean Release?` With `--json` the same answer is in `didYouMean`, which is `null` when no name is close.

## Fixed

- After `Clear`, the rule line stays in place, so you can click it and type the next rule. Before, it moved down, and a click where it had been could turn `Select` off. While `Undo` stands under the line, the suggestions open above it.
- In `By map`, the number of matches above the exercise list now counts the exercises the list shows, also when some or all of them are on other hosts.
- `gh-md-editor focus select 'git --all'` says that `--all` goes outside the quotes and shows the right command. The same goes for `--json` and `--help`.

## Good to know

- A script that runs `focus select` with a name behind `--exclude` that does not exist now gets exit code 2 and no list. A state, type or difficulty that no exercise has at the moment is still fine there.
- The rule line still moves down when you close the message that has `Undo`, because the panel then gets smaller.

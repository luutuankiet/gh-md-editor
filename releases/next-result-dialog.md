The result of `Check solution` now says what happened and what to do next.

## Changed

- **Three clear results: `Passed`, `Not yet` and `No result`.** Each one says what the grader agent did.
- **After a pass, the main button is the next step.** In a focus session it opens the next exercise, and names the host when that exercise is on another one. When nothing is left it is `Finish session`. Without a session it is `See what is next`.
- **After a miss, the green button on the exercise reads `Check again`.**
- **`Show on Map` in the dialog** opens the Map on the exercise you just passed.
- **A check that could not finish says why.** The grader did not start, is not signed in, took too long, or a file could not be saved. It does not count as a try.

## Fixed

- **A blocked new tab no longer goes unnoticed.** The dialog says so and gives you a link to the next exercise.

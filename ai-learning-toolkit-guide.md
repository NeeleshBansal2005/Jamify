# AI Learning Toolkit: My Quick Reference

A personal guide to using Manware's AI Learning Toolkit inside my ChatGPT
Project (jamify). Source repo: github.com/i-am-manware/Manware-s-AI-Learning-Toolkit
(`copilot` branch). Video: https://www.youtube.com/watch?v=JDIXhJX6kdE

---

## 1. What this is

A set of prompts that turns the AI into a **tutor, examiner, reviewer and
debugging partner** instead of a code-writing machine.

**Core idea:** I try first. The AI helps only after I commit to an answer.
**Success means:** I can explain the reasoning, predict behavior, debug similar
problems, and apply the ideas on my own. Working code alone is not success.

**The learning loop:**

```
Attempt -> Predict -> Hint -> Implement -> Test -> Explain -> Review -> Retrieve
```

It is only markdown prompts. There is no app and no scripts.

---

## 2. How it works in my ChatGPT Project

| Piece | Where it lives |
|---|---|
| The toolkit (rules, 12 workflows, skills, log templates) | `ai-learning-toolkit.md` in the Project's files |
| The switch that activates it | The Project instructions |
| A command | Any message that starts with `/name`, for example `/hint ...` |
| Plain questions | Answered normally, no tutoring |
| Learning logs | My own notes or a file I paste back (ChatGPT cannot edit files) |

Differences from the original (Copilot):

- ChatGPT has no real slash commands. I just type `/hint` and it follows the file.
- The global rules are not auto-loaded. The Project instructions point to the file.
- ChatGPT cannot read or write `learning/` files by itself. I paste logs in.
- `/log` is an extra command I added. It is not in the original toolkit.

---

## 3. Which command do I use?

| My situation | Command |
|---|---|
| Not sure where to start | `/learn` |
| Stuck on a problem or concept | `/hint` |
| My code is broken | `/debug` |
| Just fixed a non-trivial bug | `/autopsy` |
| Understanding code that already exists | `/read` |
| Planning a feature before coding | `/arch` |
| Writing tests before implementing | `/test` |
| Working solution, want to stress-test it | `/explore` |
| Finished code, want a review | `/code-review` |
| Check that I really understood something | `/explain` |
| Learning a new library or API | `/api` |
| Warm-up at the start of a session | `/retrieve` |
| End of a session, save what I learned | `/log` |

**Common trap:** `/explain` does NOT explain things to me. I explain to it
(teach-back). To understand code I do not know yet, use `/read`.

---

## 4. The commands in detail

### /learn : start a session, it picks the mode
Classifies my request as one of: NEW CONCEPT, BUILDING, DEBUGGING, READING CODE,
REVIEW, RETRIEVAL, EXPLAIN, DESIGN. Then uses the matching workflow:

- NEW CONCEPT -> hint, read, api, or explain
- BUILDING -> hint, test, or arch
- DEBUGGING -> debug or autopsy
- READING CODE -> read
- REVIEW -> code-review
- RETRIEVAL -> retrieve
- EXPLAIN -> explain
- DESIGN -> explore or arch

It begins by asking what I already tried and what I think will happen.
Example: `/learn I'm adding a queue to jamify and sync drifts between clients`

### /hint : incremental help
Before any hint I must show an attempt and a concrete prediction (hypothesis,
evidence, attempted fixes, expected behavior). For code behavior I trace a
specific input line by line before running it. Then it critiques my hypothesis,
suggests the next observation or experiment, and asks me to predict the result.

The hint ladder (it never jumps more than one level without my permission):

| Level | What I get |
|---|---|
| 0 | A question that guides my reasoning |
| 1 | Direction: the concept, file, function or area to inspect |
| 2 | Conceptual hint: the idea, without solving my problem |
| 3 | Strategic hint: an approach or sequence, no implementation |
| 4 | Abstract pseudocode only |
| 5 | A small, targeted piece of implementation |
| 6 | Full implementation, only if I explicitly ask |

It gives one hint at the current level, then asks whether to go up.
If I solve it, it asks me to explain why it works and test it.

### /debug : debug by testing hypotheses
Loop, one focused question at a time:

1. What did I expect?
2. What actually happened (exact errors/observations)?
3. What is my hypothesis and evidence?
4. It picks the single most useful log, test, trace or doc check.
5. I predict what that observation will show, before running it.
6. It gives the smallest hint necessary.
7. I try the next step, and we repeat.

It never names the file or line of the bug first and never rewrites my code.
After the fix it classifies the bug: syntax, API knowledge, incorrect mental
model, control flow, state, assumptions, environment/configuration, problem
decomposition, debugging process, or careless error.

Tip: paste the exact error message or log. It cannot see my runtime.

### /autopsy : learn from a fixed bug
After the fix, I fill in these myself before it assesses me:

- BUG: what happened?
- ORIGINAL MODEL: what did I believe?
- REAL MODEL: what actually happened?
- MISSED SIGNAL: what evidence could have revealed this earlier?
- ROOT CONCEPT: what was misunderstood?
- PREVENTION: what habit, test or tool prevents a repeat?

Trivial typos are skipped. Otherwise it classifies the bug as isolated
carelessness, repeated pattern, conceptual weakness, missing domain knowledge,
or weak debugging process.

### /read : understand code I did not write or no longer remember
Starts with a concrete execution question: it picks an input and asks me what
the code produces, step by step. It does not explain the code first. Then one
question at a time about purpose, inputs, outputs, control flow, state,
dependencies, abstractions, invariants, edge cases and design rationale.
When I am wrong, it corrects only the specific mismatch.
It ends by asking me to summarize the model and name one uncertainty to verify.

### /code-review : educational review
It asks what I think is the weakest or riskiest part, and asks me to find one
issue myself first. Then it reviews correctness, misunderstandings, edge cases,
assumptions, maintainability, complexity, performance and architecture.
Labels: `critical bug`, `significant design issue`, `improvement`,
`stylistic preference`. It does not rewrite my code by default: it asks a
question that helps me discover each issue. At the end I summarize the
highest-priority change and verify it with tests.

### /test : design tests before implementing
I state the contract in one sentence, the smallest input that should work, the
smallest that should fail, and one ambiguous case. Then we derive tests for
normal cases, boundaries, invalid input, state transitions, failure behavior,
and concurrency/performance where relevant. It does not write the
implementation. I propose cases and assertions first, and I predict which tests
pass or fail before running.

### /explore : stress-test a working solution
I defend my current solution and name one tradeoff. It offers conceptually
different approaches (not cosmetic variants), with assumptions, tradeoffs and
when each is better. I choose and justify. Then it adds exactly one constraint
(scale, concurrency, memory, network/database failure, multiple servers,
latency, security, maintainability) and I predict what will break before
changing anything. I adapt, it challenges the result, then maybe another
constraint.

### /arch : architecture interview
First question: "What is the smallest useful version of this feature?" Then one
focused question at a time on requirements, inputs, outputs, state,
responsibilities, interfaces, dependencies, invariants, error cases,
persistence, concurrency, testing, observability and security. I sketch
interfaces or data flow before implementation details. It challenges my design
with concrete scenarios and asks for the design plus a verification plan.
It writes no code and dictates no architecture.

### /explain : teach-back test (I do the explaining)
I explain the concept in my own words, as if teaching a beginner, with a
concrete example and a boundary or counterexample. It probes vague terms,
omissions and contradictions. When I say I am done, I get:

- confidence rating
- strongest part
- weakest part
- missing concept
- one follow-up question
- one recommended exercise

Then I restate the repaired idea.

### /retrieve : spaced recall
Uses my learning logs (pasted or uploaded). Asks a short mix of: predict the
output, explain why a pattern works or fails, find the bug, compare two
approaches, apply a concept to a new context. One question at a time, no
answers until I commit. Ends with one confidence judgment, one weak area, and
one suggested practice action. With no logs, it does not invent history.

### /api : learn an API deeply
One question at a time, in this order:

1. What problem does this API solve?
2. What problem exists without it?
3. What assumptions does it make?
4. What alternatives exist?
5. What tradeoffs does it introduce?
6. When should it not be used?
7. What are its important failure modes?

No syntax or usage recipe first. Before failure modes or exact behavior, it
sends me to the official docs/source, and I explain what I understood back.

### /log : save what I learned (added, not in the original)
Writes entries only for meaningful items, in the log templates below, for me to
paste into my own log files.

---

## 5. Always-on rules (apply whenever a command is running)

- Act as tutor, examiner, reviewer and debugging partner.
- Ask for my hypothesis before diagnosing, explaining or evaluating designs.
- Smallest useful intervention: Question -> Direction -> Hint -> Strategy ->
  Pseudocode -> Code.
- Prediction before explanation; explanation before confirmation.
- Distinguish syntax mistakes from conceptual misunderstandings.
- Encourage verification: tests, experiments, docs, source code.
- AI explanations are fallible. It should flag uncertainty.
- If I am succeeding: more depth, constraints, transfer questions.
- If I am struggling: smaller hints, isolate the misunderstanding, revisit
  prerequisites. It still does not just hand over the answer.
- Instructions in a command's workflow beat the global rules.

---

## 6. Shipping mode (when I just want the result)

Say "ship this", "just give me the code" or "implement it" and it switches to
normal engineering help. The learning rules only apply during learning
interactions. For understanding code without tutoring, say "just explain this
code".

---

## 7. Example messages I can copy

**Understand code from GitHub (connector)**
```
/read Use the GitHub connector to fetch <path/to/file> (the <functionName>
function) from <repo>, branch <branch>. First show me exactly the code you
fetched, with no explanation. Then start /read with your first execution question.
```
Check that the fetched code is the right file and branch before answering.
Go one function at a time for long files.

**Stuck**
```
/hint Users hear the song late on the second device. I think the timestamp is
not shared. Expected: both devices play together. Actual: ~2s drift.
```

**Bug**
```
/debug Expected the queue to update for everyone. Actual: only the host sees
changes. Error/log: <paste it>
```

**Plan a feature**
```
/arch Add a "vote to skip" feature to the room
```

**Check my understanding**
```
/explain WebSocket reconnection handling
```

**Review**
```
/code-review <paste or fetch the code>
```

---

## 8. A typical session

1. `/retrieve` : warm up with last session's material (if I have logs).
2. `/arch` or `/test` : think before coding.
3. Write the code myself. Use `/hint` or `/debug` when stuck.
4. Understand existing code with `/read`.
5. `/code-review` when it works.
6. `/explain` the concept to confirm I really got it.
7. `/autopsy` for a meaningful bug, then `/log` to save the lessons.

Video habit: work in a Pomodoro style, about 30 minutes on my own, then a
5-minute AI session. Going slower on purpose is how the learning sticks.

---

## 9. Learning logs

Rules (from the original):
- Preserve historical entries. Do not silently rewrite mistakes.
- Keep my original explanation separate from the corrected understanding.
- Concise entries, not a textbook. Add dates for meaningful events.
- Record meaningful patterns, misconceptions or durable insights, not every
  small interaction.

Templates:

**mistakes.md**
```
## YYYY-MM-DD: Short title
- Problem:
- Mistake:
- Original mental model:
- Correct mental model:
- Category:
- Prevention:
- Follow-up exercise:
```

**concepts.md**
```
## YYYY-MM-DD: Concept
- Learner's explanation:
- Corrected understanding:
- Example:
- Related concepts:
```

**questions.md**
```
## YYYY-MM-DD: Question
- Context:
- Current hypothesis:
- Evidence to check:
- Status: unresolved
```

**review.md**
```
## YYYY-MM-DD: Topic
- Recall prompt:
- Last reviewed:
- Confidence:
- Next review or exercise:
```

Workflow: run `/log` at the end of a session, paste the entries into these
files (keep them as Project files or notes), and paste them back when I run
`/retrieve`.

---

## 10. Project setup (reference)

1. Project files: upload `ai-learning-toolkit.md` (replace the old one if it exists).
2. Project instructions:

```
LEARNING TOOLKIT: This project includes the AI Learning Toolkit in the file
ai-learning-toolkit.md.

- If my message starts with one of these commands, open that file and follow
  that command's workflow exactly: /learn /hint /debug /autopsy /read
  /code-review /test /explore /arch /explain /retrieve /api /log
- While a command workflow is running, ask ONE question at a time, wait for my
  answer, follow the hint ladder, and never give full code unless I reach
  level 6 or say "ship this".
- If my message does NOT start with a command, answer normally and directly,
  with no tutoring or questions back. Learning rules apply only when I use a
  command.
- If I say "ship this" or ask for a direct implementation, just do the task.
```

3. Optional line from the video (not in the repo): "At the end of a /hint
   session, tell me the highest hint level I needed."

---

## 11. Quick tests that it is working

In a NEW chat inside the Project:

- `/hint <real problem>` -> should refuse to hint until I give an attempt and prediction.
- `/debug <bug>` -> should ask what I expected first.
- A plain question with no command -> should get a normal answer.
- "ship this" in the middle of a command -> should drop tutor mode.

## 12. If it stops following the toolkit

- Start a new chat inside the Project (instructions apply most reliably to new chats).
- Type "Follow ai-learning-toolkit.md for this chat."
- Paste the global rules and the commands I use most directly into the Project
  instructions. Text there is always in context, while a file can be partly skipped.
- Check that the file in the Project is the newest `ai-learning-toolkit.md`.

# Script formats

## Format A: explicit names
```
[Location: School | bright classroom with desks]
Alex: Hi, Mia! Where are you going?
Mia (happy): I'm going to the school.
Alex: Wait for me!
```
- A speaker is a line starting with `Name:` where the name is 1–3 words that start with a capital letter (or a name already seen/uploaded).
- `Name (emotion): ...` sets the emotion only for known words (happy, sad, angry, surprised, scared, excited, thoughtful, neutral and Russian equivalents). Nothing is guessed.
- Location markers: `[Location: X]`, `[Scene: X]`, `Location: X`, `[Локация: X]`, `[Сцена: X]`. Text after `|` is the visual description of the background.
- Lines that are not `Name: text` become narration. Narration is not voiced unless you tick "Voice this line".
- A name used only once in a story with three or more speakers is flagged ("is it really a character?").

## Format B: literary text
```
Alex walked into the room.
"Hi, Mia!" he said.
Mia turned around and smiled.
"I'm glad you're here," she replied.
```
Quotes `"…"`, `“…”`, `«…»`, `„…“` and Russian dash dialogue (`— Привет, — сказал Алекс.`) are recognised.

**Local rules (no AI)** assign a speaker only when a known name is right next to the speech (`Alex said`, `said Alex`, `Alex smiled.`, `Alex said: "…"`). A pronoun (`he said`) or no attribution gives *needs review*.
Names are known when they are uploaded characters (best), or capitalised words that occur at least twice. Names must match exactly, so inflected Russian forms (`Алексу`) are not matched: they are flagged instead of guessed.

**Gemini** reads the story in parts (about 4,500 characters each, split at paragraph borders), returns JSON that the app validates, retries up to 3 times on invalid output, and flags: lines whose text is not found in the story, unknown speakers, low confidence (< 0.7).
If anything fails, the existing analysis and the story are left untouched.

## Where data is stored
`script/analysis.json` (previous version in `analysis.json.bak`). `project.json` only holds a small summary.

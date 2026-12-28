---
name: "karpathy-explainer"
description: "Explain a topic, code, paper or LLM output Karpathy's way: ASD-STE100-style text, diagram, interactive HTML, 3b1b-style video or one-page cheat sheet. Use whenever asked to explain or summarize to learn."
---

# Karpathy explainer

The goal is that the reader understands the subject and can check it, with little effort. Andrej Karpathy's post (2 October 2026) gives four output formats, each one richer than the one before: controlled English, diagram, web page, explainer video.

## Choose the format

If the user names a format, use it. Several formats can be named together. Do not ask again.

If the user names none:
- For a plain "explain", answer in level 1. Add a level 2 diagram when the subject has connected parts, ordered steps or a comparison. Then offer the next level in one line.
- If the user clearly wants something richer but does not say which, ask which format.

Build level 3 or 4 only on request, because they cost much more time.

| Level | Format | The user says, for example |
|---|---|---|
| 1 | Text, about 80% of ASD-STE100 | "explain", "simply" |
| 2 | Diagram | "draw", "diagram", "show me" |
| 3 | Interactive HTML page | "in HTML", "interactive" |
| 4 | Narrated MP4 video | "video", "clip", "movie", "3b1b" |

One variant sits beside the levels: the **cheat sheet**, a static one-page reference. Use it when the user says "cheat sheet", "one-pager" or "reference sheet". Follow the "Variant: cheat sheet" section.

## Rules for all levels

- Get the facts first. Read the source that the user gave. A clear explanation of a wrong fact does more harm than an unclear one.
- Add nothing that the source does not support. If you add background knowledge, say so.
- Keep every condition, exception and level of doubt. "Can fail" must not become "fails".
- Keep code, commands, paths, error text, numbers and versions exactly as written.
- Answer in the user's language. STE is an English standard, so in other languages apply only its sentence and structure rules.
- Label invented or simplified data as such. Say what you did not verify.

## Level 1: text

"80% of the way to ASD-STE100" means: obey the structure rules, but choose words freely when the strict dictionary would make the text awkward.

- Start with the answer or the main idea.
- Instructions: 20 words or fewer per sentence, one instruction per sentence, imperative form.
- Descriptions: 25 words or fewer per sentence, six sentences or fewer per paragraph.
- Use active voice and simple tenses. Avoid "-ing" verb forms.
- Use one word for one thing. Do not change terms for variety.
- Keep noun groups to three words or fewer.
- Do not use contractions or semicolons. Do not drop words to make a sentence shorter.
- Define each technical term when it first appears.

If the user asks for strict STE, use only dictionary words that you are sure of, and mark the doubtful ones. Never claim that the text is certified or fully compliant, because you cannot verify that.

## Level 2: diagram

- One diagram answers one question. Make a second diagram instead of a crowded one.
- Pick the form from the content: flowchart for steps, sequence diagram for messages between parts, tree for hierarchy, table for comparison.
- Use about 12 nodes or fewer, with short labels. Label the arrows with what moves or happens.
- Draw it as an inline graphic if the chat can show one. If the chat shows only text (for example Mermaid source in VS Code), make a PNG image and give its full path.
- Add two or three sentences that say what to notice. Write them with the level 1 rules.

## Level 3: web page

- Deliver one self-contained HTML file, or publish it if the environment can.
- Let the reader change something and see the effect: a slider, a step button, a toggle. Interaction is the reason to choose a page over a diagram.
- Order: main idea, interactive model, details, limits of the explanation.
- Open the page and test each control before you deliver it. If you cannot, say that you did not test it.

## Level 4: video (MP4)

Style: like 3Blue1Brown. Build one idea at a time with animation, start from a concrete example, and show the picture before the formula.

### Tools and defaults

- Pillow for frames, `imageio-ffmpeg` for the bundled ffmpeg, `edge-tts` for narration. Use Manim only if the user asks.
- Install: `python -m pip install pillow imageio-ffmpeg edge-tts`. Get the ffmpeg path with `imageio_ffmpeg.get_ffmpeg_exe()`; do not expect `ffmpeg` on PATH.
- Voice: `en-US-AndrewNeural`, rate `-4%`. For other languages, pick a matching neural voice and name it. Use another voice if the user asks.
- Picture: 1280x720, 15 fps, drawn at 2x and then downsampled.
- Do not ask about voice, tools or layout. Ask only about things that change the content.
- Check the packages first. If one is missing, ask the user before you install it.
- On Windows, use `py` in place of `python`. Do not add `-I`, because it hides user packages.
- `edge-tts` is online: the narration text goes to Microsoft. Tell the user. If the text can hold private or confidential details, ask before you send it.
- If the user has an ElevenLabs key set and asks for it, use it. Never ask for a key in the chat.

### Steps

1. Write an outline as a table: for each scene, what is on screen and what the narration says. Show it to the user and wait for approval before you render.
2. Draw every thing that the narration names. Keep labels short. Captions: 2 lines or fewer.
3. Make one audio file per scene:
   `python -m edge_tts --voice en-US-AndrewNeural --rate=-4% --file <text file> --write-media <mp3>`
   A request can fail with `NoAudioReceived`. Retry it up to three times.
4. Scene length = 0.5 s lead + audio length + 1.0 s tail. Build one WAV file with matching silence, so that audio and picture stay in step.
5. Send raw RGB frames to the bundled ffmpeg (libx264, yuv420p, AAC audio).
6. Check lightly: duration and streams, `volumedetect` for silent audio, and one image sheet with a frame from each scene. Look for overlaps and cut-off text.
7. Give the full path and the length. Say that you did not listen to the audio, and ask the user to play it.

### Fallbacks

- If `edge-tts` cannot connect, use an offline voice on the user's computer if one exists, and say which one. Do not work around a network block.
- If you cannot render video here, deliver the script and the code, and say clearly that no video was rendered.

## Variant: cheat sheet

A dense but calm page that the reader can scan and keep, in the style of an engineering drawing. It is static, so the interaction rule of level 3 does not apply.

If the user gave no topic or source, ask for it. Otherwise, build the sheet without more questions.

### Layout

- One landscape page in a single self-contained HTML file, about 1600 x 800 pixels or larger.
- A thin double frame with grid references: numbers along the top and bottom, letters along the sides.
- 4 to 6 boxed panels labelled A, B, C. Each panel has a title bar and answers one question.
- A title block at the bottom right: title, subject, source, date, sheet number.
- White background, dark ink, one blue accent. Use red only for wrong or forbidden items. Add a mark or a word too, so that color is not the only signal.
- Sans-serif for headings and text, monospace for examples, code and numbers.

### Panel types

Choose the types that fit the topic. Do not fill a panel only to complete the grid.

- Structure: a tree or block diagram of the parts.
- Anatomy: a real example with brackets and short labels on its pieces.
- Comparison table: options, forms or states.
- Before and after: a wrong version beside the correct version.
- Limits: key numbers as simple scales or bars.
- Process or timeline: steps or events in order.

### Content

- Write with the level 1 rules. Prefer labels, tables and examples to paragraphs.
- Check each fact, number and example against the source before you place it. A neat sheet looks correct even when it is not, and readers copy from it.
- If there is no source, search for one if you can. If you cannot, write in the title block that the content is not verified.

### Check before delivery

Render the page to an image and look at it, if you can. Correct overlapped text, cut-off labels, lines that cross text and large empty areas. If you cannot render it, say so. Deliver the HTML file, and an image of the page when you made one.
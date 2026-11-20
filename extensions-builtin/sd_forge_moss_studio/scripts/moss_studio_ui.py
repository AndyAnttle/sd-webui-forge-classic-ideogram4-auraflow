"""MOSS Studio - Layout/region editor for MOSS-Image, inside the generation area.

Collapsed accordion = the extension does nothing at all. While open, the JS canvas
(javascript/moss_studio.js) keeps an OFFICIAL MOSS-Image Layout draft
(width/height/bbox_coord_space:"abs"/bbox_format:"xyxy"/summary/items) in a hidden textbox -
the same channel pattern as Ideogram4 Studio. This script validates that draft, compiles it
with the OFFICIAL compiler (moss_studio/compiler.py, a verbatim copy of
https://github.com/OpenMOSS/MOSS-Image/blob/main/skills/moss-image-prompt-enhancer/scripts/compile_prompt.py,
Apache-2.0) and replaces the positive prompt with the compiled layout JSON.

Why the compiler is copied instead of rewritten: it IS the model's format contract
(pixel "abs"/xyxy draft -> "abs_centralized"/yxyx centered boxes, the field whitelist,
reject-unknown-fields). Its own upstream test battery runs against this copy:
Artifacts/test_harness/moss_official_compiler_test.py, and the JS ports of the same
compile/decompile are round-tripped against it in moss_roundtrip_test.mjs.

Deliberate behaviours:
* an unusable draft never changes the prompt: it is reported (console + PNG-info comment)
  and generation continues with the normal prompt;
* the layout JSON is only used when the loaded engine really is MOSS-Image;
* the reference method (Edit) is applied through p.override_settings, so the user's
  [Moss-Image] Reference Method setting is restored right after the run. The option is read
  by the MOSS engine only, so applying it while another model is loaded is inert.
"""

import json
import os
import sys
from pathlib import Path

ROOT = str(Path(__file__).resolve().parents[1])
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import gradio as gr

import modules.shared as shared
from modules import errors, paths, scripts
from modules.ui_components import InputAccordion

from moss_studio import compiler

OFF = "Layout only (no image reference)"
METHOD_CHOICES = {
    OFF: None,
    "Edit with reference - ai-toolkit": "ai-toolkit",
    "Edit with reference - Moss-Image-Edit": "Moss-Image-Edit",
}

# the official Comfy-Org release of the edit adapter (found under models/Lora by name)
DEFAULT_EDIT_LORA = "moss_image_edit_lora_rank_64_bf16"

NOTE = (
    "Boxes on the canvas are where objects go: the prompt becomes the official Layout JSON "
    "(summary + items; labels object/character/text; tags and palette supported), compiled by the "
    "official OpenMOSS compiler - an invalid draft is reported, never guessed.\n\n"
    "Image **editing** additionally needs the source picture in **ImageStitch Integrated** and the "
    "official edit LoRA under models/Lora. Measured on this install: MOSS lands **one** instruction "
    "per generation, so ask for one operation at a time."
)

CARD_NOTE = (
    "\"card settings\" writes the model card defaults into the normal controls (Euler / Simple / "
    "50 / CFG 3.0 / Shift 5.0) - they stay fully editable. The card's negative-branch layer "
    "skipping is not implemented in this codebase, so nothing sets it."
)


def load_draft(raw):
    """Hidden-textbox content -> (draft, error). Studio-only keys ("studio") are stripped and
    disabled items dropped; what is left is an official draft or nothing."""
    if not raw or not raw.strip():
        return None, "no layout"
    try:
        state = json.loads(raw)
    except Exception as e:
        return None, f"state is not JSON: {e}"
    if not isinstance(state, dict):
        return None, "state is not an object"

    meta = state.pop("studio", None)
    disabled = set()
    if isinstance(meta, dict) and isinstance(meta.get("disabled"), list):
        disabled = {i for i in meta["disabled"] if isinstance(i, int)}

    if disabled and isinstance(state.get("items"), list):
        state["items"] = [it for i, it in enumerate(state["items"]) if i not in disabled]
    if not isinstance(state.get("items"), list) or not state["items"]:
        return None, "no enabled items"
    return state, None


def compile_draft(draft):
    """Official compiler; raises ValueError carrying the model-format reason."""
    return compiler.compile_prompt(draft)


def find_lora(name):
    """Path of a LoRA file under models/Lora by file name (any subfolder); None if absent."""
    name = (name or "").strip()
    if not name:
        return None
    target = name.lower()
    if not target.endswith(".safetensors"):
        target += ".safetensors"
    root = os.path.join(paths.models_path, "Lora")
    for dirpath, _dirs, files in os.walk(root):
        for f in files:
            if f.lower() == target:
                return os.path.join(dirpath, f)
    return None


def loaded_is_moss() -> bool:
    try:
        from backend.diffusion_engine.moss_image import MOSSImage
    except Exception:
        return False
    return isinstance(shared.sd_model, MOSSImage)


class MOSSStudio(scripts.ScriptBuiltinUI):
    sorting_priority = 18137

    def title(self):
        return "MOSS Studio"

    def show(self, is_img2img):
        return scripts.AlwaysVisible

    def ui(self, is_img2img):
        tab = "i2i" if is_img2img else "t2i"

        with InputAccordion(False, label=self.title()) as enabled:
            gr.Markdown(NOTE)
            gr.Markdown(CARD_NOTE)

            # official Layout draft written by the JS canvas
            state_box = gr.Textbox(elem_id=f"moss_studio_state_{tab}", label="moss_studio_state",
                                   visible=False, value="")

            # anchor the JS studio builds itself inside (same contract as ideogram4_studio)
            gr.HTML(elem_id=f"moss_studio_canvas_{tab}")

            with gr.Row():
                method = gr.Dropdown(choices=list(METHOD_CHOICES), value=OFF,
                                     label="Image reference",
                                     info="the source image goes to ImageStitch Integrated")
                edit_lora = gr.Textbox(value=DEFAULT_EDIT_LORA, label="Edit LoRA",
                                       info="file name under models/Lora ; empty = no LoRA tag")
                lora_weight = gr.Slider(minimum=0.0, maximum=2.0, step=0.05, value=1.0,
                                        label="Edit LoRA weight")

        # the state box carries a whole layout JSON: keep it out of ui_settings.json
        for comp in (enabled, method, edit_lora, lora_weight, state_box):
            comp.do_not_save_to_config = True

        return enabled, method, edit_lora, lora_weight, state_box

    def before_process(self, p, enabled, method_label, edit_lora, lora_weight, state_box):
        """Reference method and LoRA tag are decided here: p.override_settings is read before the
        model load and restored by process_images afterwards, so the user's setting is never left
        changed. Layout and reference are independent on purpose - MOSS edits from a plain
        instruction too, so an empty canvas must not disable edit mode."""
        self._compiled = None
        self._lora_tag = ""
        self._method = None
        self._draft_items = 0
        self._draft_size = None
        if not enabled:
            return

        draft, err = load_draft(state_box)
        compiled = None
        if err is None:
            try:
                compiled = compile_draft(draft)
            except Exception as e:
                err, compiled = str(e), None

        if compiled is None:
            # no layout this run: the prompt is kept as the user wrote it
            errors.report(f"[MOSS Studio] layout not used: {err}")
            p.comment(f"MOSS Studio: layout not used - {err}")
        else:
            self._compiled = compiled
            self._draft_items = len(draft["items"])
            self._draft_size = (draft["width"], draft["height"])

        method = METHOD_CHOICES.get(method_label)
        if method is None:
            return
        p.override_settings = {**(p.override_settings or {}), "moss_do_reference": method}
        self._method = method

        name = (edit_lora or "").strip()
        if not name:
            return
        if find_lora(name) is None:
            msg = f'edit LoRA "{name}" not found under models/Lora - no LoRA tag added'
            errors.report(f"[MOSS Studio] {msg}")
            p.comment(f"MOSS Studio: {msg}")
            return
        # extra-network tags are parsed after scripts.process, so a tag may be prepended here
        self._lora_tag = f"<lora:{os.path.splitext(name)[0]}:{lora_weight}>"

    def process(self, p, enabled, method_label, edit_lora, lora_weight, state_box):
        """The layout prompt itself - here the engine is already loaded, so this is where the
        "is it really MOSS" gate belongs: a layout JSON sent to another model would be noise."""
        compiled = getattr(self, "_compiled", None)
        lora_tag = getattr(self, "_lora_tag", "")
        method = getattr(self, "_method", None)
        if not enabled or (not compiled and not method):
            return

        if not loaded_is_moss():
            msg = "loaded model is not MOSS-Image - Studio not applied"
            errors.report(f"[MOSS Studio] {msg}")
            p.comment(f"MOSS Studio: {msg}")
            return

        if compiled:
            # extra-network tags survive inside the layout prompt, prepend them the same way
            prompt = lora_tag + compiled
        else:
            # edit without a canvas: keep the instruction the user typed, add the LoRA tag to it
            prompt = (getattr(p, "prompt", "") or "").strip()
            if lora_tag and lora_tag not in prompt:
                prompt = lora_tag + prompt
        if not prompt:
            return

        # all_prompts is (re)sliced into p.prompts per batch/iteration, so this covers every one
        if isinstance(p.all_prompts, list) and p.all_prompts:
            p.all_prompts = [prompt for _ in p.all_prompts]
        else:
            p.all_prompts = [prompt]

        if compiled:
            w, h = getattr(self, "_draft_size", ("?", "?"))
            desc = f"layout {getattr(self, '_draft_items', 0)} item(s), {w}x{h}"
        else:
            desc = "prompt only"
        if method:
            desc += f", reference {method}"
        p.extra_generation_params = {
            **(p.extra_generation_params or {}),
            "MOSS Studio": desc,
        }

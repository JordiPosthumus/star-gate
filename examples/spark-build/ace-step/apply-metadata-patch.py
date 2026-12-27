"""Wire sampler_mode (default heun), dcw_enabled (default False), use_cot_metas, and provenance into ACE-Step API."""
import ast
from pathlib import Path

ROOT = Path('/opt/ace-step/acestep')


def patch_file(rel: str, transform) -> None:
    path = ROOT / rel
    before = path.read_text()
    after = transform(before)
    ast.parse(after, filename=str(path))
    if after != before:
        path.write_text(after)


def patch_param_parser(text: str) -> str:
    if '"sampler_mode":' in text:
        return text
    anchor = '    "infer_method": ["infer_method", "inferMethod"],\n'
    if text.count(anchor) != 1:
        raise RuntimeError('PARAM_ALIASES anchor missing in release_task_param_parser.py')
    addition = (
        '    "sampler_mode": ["sampler_mode", "samplerMode", "solver"],\n'
        '    "dcw_enabled": ["dcw_enabled", "dcwEnabled"],\n'
        '    "use_cot_metas": ["use_cot_metas", "cot_metas", "cot-metas", "useCotMetas"],\n'
    )
    return text.replace(anchor, anchor + addition, 1)


def patch_request_models(text: str) -> str:
    if 'sampler_mode:' not in text:
        anchor = '    infer_method: str = "ode"  # "ode" or "sde" - diffusion inference method\n'
        if text.count(anchor) != 1:
            raise RuntimeError('infer_method anchor missing in release_task_models.py')
        addition = (
            '    sampler_mode: Literal["euler", "heun"] = "heun"\n'
            '    dcw_enabled: bool = False\n'
        )
        text = text.replace(anchor, anchor + addition, 1)
    if 'use_cot_metas:' not in text:
        anchor2 = '    use_cot_caption: bool = True\n'
        if text.count(anchor2) != 1:
            raise RuntimeError('use_cot_caption anchor missing in release_task_models.py')
        text = text.replace(anchor2, '    use_cot_metas: Optional[bool] = None\n' + anchor2, 1)
    return text


def patch_request_builder(text: str) -> str:
    if 'sampler_mode=' in text:
        return text
    pre_anchor = '    payload = dict(\n'
    if text.count(pre_anchor) != 1:
        raise RuntimeError('payload anchor missing in release_task_request_builder.py')
    pre_add = (
        '    raw_cot_metas = parser.get("use_cot_metas")\n'
        '    use_cot_metas = (\n'
        '        None\n'
        '        if raw_cot_metas is None or str(raw_cot_metas).strip() == ""\n'
        '        else parser.bool("use_cot_metas")\n'
        '    )\n\n'
    )
    text = text.replace(pre_anchor, pre_add + pre_anchor, 1)

    infer_anchor = '        infer_method=parser.str("infer_method", "ode"),\n'
    if text.count(infer_anchor) != 1:
        raise RuntimeError('infer_method anchor missing in release_task_request_builder.py')
    text = text.replace(
        infer_anchor,
        infer_anchor
        + '        sampler_mode=parser.str("sampler_mode", "heun"),\n'
        + '        dcw_enabled=parser.bool("dcw_enabled", False),\n',
        1,
    )

    cot_anchor = '        use_cot_caption=parser.bool("use_cot_caption", True),\n'
    if text.count(cot_anchor) != 1:
        raise RuntimeError('use_cot_caption anchor missing in release_task_request_builder.py')
    text = text.replace(cot_anchor, '        use_cot_metas=use_cot_metas,\n' + cot_anchor, 1)
    return text


def patch_generation_setup(text: str) -> str:
    if 'sampler_mode=' not in text:
        anchor = '        infer_method=req.infer_method,\n'
        if text.count(anchor) != 1:
            raise RuntimeError('infer_method anchor missing in job_generation_setup.py')
        text = text.replace(
            anchor,
            anchor
            + '        sampler_mode=getattr(req, "sampler_mode", "heun"),\n'
            + '        dcw_enabled=getattr(req, "dcw_enabled", False),\n',
            1,
        )
    old_cot = '        use_cot_metas=not sample_mode,\n'
    if old_cot in text:
        pre_params = '    params = GenerationParams(\n'
        if text.count(pre_params) != 1:
            raise RuntimeError('GenerationParams anchor missing in job_generation_setup.py')
        cot_calc = (
            '    req_cot_metas = getattr(req, "use_cot_metas", None)\n'
            '    resolved_cot_metas = (\n'
            '        (bool(thinking) if req_cot_metas is None else bool(req_cot_metas))\n'
            '        and not sample_mode\n'
            '    )\n\n'
        )
        text = text.replace(pre_params, cot_calc + pre_params, 1)
        text = text.replace(old_cot, '        use_cot_metas=resolved_cot_metas,\n', 1)
    return text


def patch_inference(text: str) -> str:
    anchor = '        extra_outputs["lm_metadata"] = lm_generated_metadata\n'
    if text.count(anchor) != 1:
        raise RuntimeError('Pinned ACE result metadata location differs')
    if 'extra_outputs["effective_caption"]' not in text:
        text = text.replace(
            anchor,
            anchor
            + '        extra_outputs["effective_caption"] = dit_input_caption\n'
            + '        extra_outputs["effective_lyrics"] = dit_input_lyrics\n',
            1,
        )
    if 'extra_outputs["effective_sampler_mode"]' not in text:
        cap_anchor = '        extra_outputs["effective_lyrics"] = dit_input_lyrics\n'
        text = text.replace(
            cap_anchor,
            cap_anchor
            + '        extra_outputs["effective_sampler_mode"] = params.sampler_mode\n'
            + '        extra_outputs["effective_dcw_enabled"] = params.dcw_enabled\n'
            + '        extra_outputs["effective_use_cot_metas"] = params.use_cot_metas\n',
            1,
        )
    return text


patch_file('api/http/release_task_param_parser.py', patch_param_parser)
patch_file('api/http/release_task_models.py', patch_request_models)
patch_file('api/http/release_task_request_builder.py', patch_request_builder)
patch_file('api/job_generation_setup.py', patch_generation_setup)
patch_file('inference.py', patch_inference)

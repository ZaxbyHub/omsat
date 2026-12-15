"""Bounded offline scoring and promotion checks for closeout model evidence."""

from __future__ import annotations

from datetime import datetime, timezone
import math
import re

from closeout_capture_evidence import qualify


MAX_CASES, MAX_TEXT, MAX_ID = 10_000, 200_000, 256
HASH_RE = re.compile(r"[0-9a-fA-F]{64}\Z")
WORD_RE = re.compile(r"\d+(?:[.,]\d+)+|[^\W_]+(?:['’][^\W_]*)*", re.UNICODE)
HEADING_RE = re.compile(r"^\s*([^:\n]{1,80}?)\s*:", re.MULTILINE)
TAIL_LABEL_RE = re.compile(r"(?:^|[\n.])\s*([A-Za-z][A-Za-z0-9 /_-]{0,50})\s*:\s*$")
ERROR_ALIASES = {
    "reversal": "label_reversal",
    "opposite_label": "label_reversal",
    "wrong_measurement_unit": "wrong_unit",
    "date_wrong": "wrong_date",
    "boundary_token_missing": "missing_boundary_token",
}


def _string(value, name, limit=MAX_TEXT, empty=False):
    if not isinstance(value, str) or len(value) > limit or (not empty and not value.strip()):
        raise ValueError(f"{name} must be a bounded string")
    return value


def _list(value, name, limit=MAX_CASES):
    if not isinstance(value, list) or len(value) > limit:
        raise ValueError(f"{name} must be a bounded list")
    return value


def _dict(value, name):
    if not isinstance(value, dict) or len(value) > MAX_CASES:
        raise ValueError(f"{name} must be a bounded mapping")
    return value


def _normal(text):
    return " ".join(text.casefold().split())


def _words(text):
    return WORD_RE.findall(text.casefold())


def _matches_words(text_words, witnesses):
    return any(f" {' '.join(_words(value))} " in text_words for value in witnesses if _words(value))


def _number(value, name, minimum=None, positive=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be finite")
    if positive and value <= 0 or minimum is not None and value < minimum:
        raise ValueError(f"{name} is out of range")
    return value


def _hash(value):
    return isinstance(value, str) and HASH_RE.fullmatch(value) is not None


def _witnesses(spec, name, keys):
    result = {}
    witnesses = spec.get("witnesses")
    if not isinstance(witnesses, dict):
        raise ValueError(f"{name}.witnesses must be a mapping")
    for key in keys:
        values = witnesses.get(key)
        if not isinstance(values, list) or not values or len(values) > 100:
            raise ValueError(f"{name}.witnesses.{key} must be a nonempty list")
        result[key] = [_normal(_string(value, "witness")) for value in values]
    return result


def score_text(records):
    """Score hand-labeled label, measurement, date, and heading witnesses."""
    records = _list(records, "records")
    rows, counts, identities, denominators, seen = [], {}, {}, {}, set()

    def add(category, outcome, case_id, item, expected, observed):
        bucket = counts.setdefault(category, {})
        bucket[outcome] = bucket.get(outcome, 0) + 1
        ids = identities.setdefault(category, {}).setdefault(outcome, [])
        if case_id not in ids:
            ids.append(case_id)
        denominators[category] = denominators.get(category, 0) + 1
        rows.append({"case_id": case_id, "category": category, "item": item,
                     "expected": expected, "observed": observed, "outcome": outcome})

    for raw in records:
        case = _dict(raw, "case")
        case_id = _string(case.get("case_id"), "case_id", MAX_ID)
        if case_id in seen:
            raise ValueError(f"duplicate case_id: {case_id}")
        seen.add(case_id)
        text = _string(case.get("text"), "text", empty=True)
        normalized = " " + " ".join(_words(text)) + " "
        expected = _dict(case.get("expected"), "expected")

        for name, raw_spec in _dict(expected.get("labels", {}), "labels").items():
            spec = _dict(raw_spec, "label")
            wanted = spec.get("expected")
            if wanted not in ("present", "absent"):
                raise ValueError(f"invalid expected label: {name}")
            witness = _witnesses(spec, name, ("present", "absent"))
            present = _matches_words(normalized, witness["present"])
            absent = _matches_words(normalized, witness["absent"])
            outcome, observed = (
                ("ambiguous", "both") if present and absent else
                ("missing", None) if not present and not absent else
                ("exact" if (present and wanted == "present") or (absent and wanted == "absent")
                 else "opposite", "present" if present else "absent")
            )
            add("labels", outcome, case_id, name, wanted, observed)

        for name, raw_spec in _dict(expected.get("measurements", {}), "measurements").items():
            spec = _dict(raw_spec, "measurement")
            unit = _string(spec.get("unit"), "unit", 64)
            witness = _witnesses(spec, name, ("exact", "wrong_unit"))
            exact = _matches_words(normalized, witness["exact"])
            wrong = _matches_words(normalized, witness["wrong_unit"])
            outcome, observed = (
                ("ambiguous", "both") if exact and wrong else
                ("exact", "exact") if exact else
                ("wrong", "wrong_unit") if wrong else ("missing", None)
            )
            add("measurements", outcome, case_id, name,
                {"value": spec.get("value"), "unit": unit}, observed)

        for name, raw_spec in _dict(expected.get("dates", {}), "dates").items():
            spec = _dict(raw_spec, "date")
            wanted = _string(spec.get("value"), "date value", 128)
            witness = _witnesses(spec, name, ("exact", "wrong"))
            exact = _matches_words(normalized, witness["exact"])
            wrong = _matches_words(normalized, witness["wrong"])
            outcome, observed = (
                ("ambiguous", "both") if exact and wrong else
                ("exact", "exact") if exact else
                ("wrong", "wrong") if wrong else ("missing", None)
            )
            add("dates", outcome, case_id, name, wanted, observed)

        for heading in _list(expected.get("required_headings", []), "headings", 100):
            heading = _string(heading, "heading", 80)
            key = _normal(heading).rstrip(":")
            present = any(_normal(m.group(1)).rstrip(":") == key for m in HEADING_RE.finditer(text))
            add("headings", "present" if present else "missing", case_id, heading,
                heading, heading if present else None)

    return {"rows": rows, "counts": counts, "identities": identities, "denominators": denominators}


def _diagnostic(code, ids, **details):
    return {"code": code, "case_ids": list(ids), **details}


def validate_split(splits):
    """Reject nonempty holdout reuse across normalized text and audio provenance."""
    if not isinstance(splits, dict) or len(splits) > 64:
        return {"valid": False, "errors": [{"code": "invalid_splits"}]}
    errors = []
    if not splits.get("evaluation"):
        errors.append({"code": "empty_evaluation", "split": "evaluation"})
    if not splits.get("tuning"):
        errors.append({"code": "empty_tuning", "split": "tuning"})
    ids, contents, audio, families, audio_provenance = {}, {}, {}, {}, {}

    def compare(table, token, split, case_id, code):
        if token is None:
            return
        by_split = table.setdefault(token, {})
        for other_split, other_id in by_split.items():
            if other_split != split:
                errors.append(_diagnostic(code, [other_id, case_id],
                                          split=split, other_split=other_split))
        by_split.setdefault(split, case_id)

    def compare_audio_provenance(token, split, case_id, kind):
        if token is None:
            return
        by_split = audio_provenance.setdefault(token, {})
        for other_split, prior in by_split.items():
            if other_split == split:
                continue
            for other_kind, other_id in prior.items():
                if other_kind != kind:
                    errors.append(_diagnostic(
                        "audio_family_overlap", sorted((other_id, case_id)),
                        split=split, other_split=other_split,
                    ))
        by_split.setdefault(split, {}).setdefault(kind, case_id)

    for split, cases in splits.items():
        if not isinstance(split, str) or not split or not isinstance(cases, list) or len(cases) > MAX_CASES:
            errors.append({"code": "invalid_split", "split": str(split)[:MAX_ID]})
            continue
        for raw in cases:
            if not isinstance(raw, dict):
                errors.append({"code": "invalid_case_record", "split": split})
                continue
            case_id = raw.get("case_id")
            if not isinstance(case_id, str) or not case_id.strip() or len(case_id) > MAX_ID:
                errors.append({"code": "missing_case_id", "split": split})
                continue
            content = raw.get("content")
            if content is not None and (not isinstance(content, str) or len(content) > MAX_TEXT):
                errors.append(_diagnostic("invalid_content", [case_id], split=split))
                content = None
            normalized = _normal(content) if isinstance(content, str) and content.strip() else None
            exact_hash = raw.get("case_sha256", raw.get("audio_sha256"))
            root_hash = raw.get("root_audio_sha256")
            if exact_hash is not None and not _hash(exact_hash):
                errors.append(_diagnostic("invalid_audio_hash", [case_id], split=split))
                exact_hash = None
            if root_hash is not None and not _hash(root_hash):
                errors.append(_diagnostic("invalid_root_audio_hash", [case_id], split=split))
                root_hash = None
            family_tokens = []
            for key in ("source_group", "family"):
                value = raw.get(key)
                if value is not None:
                    if not isinstance(value, str) or not value.strip() or len(value) > MAX_ID:
                        errors.append(_diagnostic("invalid_audio_family", [case_id], split=split, field=key))
                    else:
                        family_tokens.append(f"{key}:{value.casefold()}")

            signature = (content, exact_hash, root_hash, tuple(family_tokens))
            prior = ids.setdefault(case_id, [])
            if prior:
                code = "case_id_content_mismatch" if any(x["signature"] != signature for x in prior) else "case_id_overlap"
                errors.append(_diagnostic(code, [case_id, case_id], split=split))
                if any(x["split"] != split for x in prior):
                    errors.append(_diagnostic("holdout_contamination", [case_id, case_id], split=split))
            prior.append({"split": split, "signature": signature})

            compare(contents, normalized, split, case_id, "content_overlap")
            compare(audio, exact_hash.casefold() if exact_hash else None, split, case_id, "audio_overlap")
            compare_audio_provenance(
                exact_hash.casefold() if exact_hash else None, split, case_id, "exact"
            )
            compare(families, root_hash.casefold() if root_hash else None, split, case_id, "audio_family_overlap")
            compare_audio_provenance(
                root_hash.casefold() if root_hash else None, split, case_id, "root"
            )
            for token in family_tokens:
                compare(families, token, split, case_id, "audio_family_overlap")

    unique, seen = [], set()
    for error in errors:
        key = tuple(sorted((name, repr(value)) for name, value in error.items()))
        if key not in seen:
            unique.append(error)
            seen.add(key)
    return {"valid": not unique, "errors": unique}


def _marker(text, marker, leading):
    wanted, actual = _words(marker), _words(text)
    if not wanted or len(actual) < len(wanted):
        return False
    return actual[:len(wanted)] == wanted if leading else actual[-len(wanted):] == wanted


def _label(text, leading):
    match = re.match(r"^\s*([^:\n]{1,80}?)\s*:", text) if leading else TAIL_LABEL_RE.search(text)
    return match.group(1).strip() if match else None


def _endpoint_observation(text, first, last, supported, controls):
    allowed = {" ".join(_words(x)) for x in supported + controls}
    lead, tail = _label(text, True), _label(text, False)
    missing_lead, missing_tail = not _marker(text, first, True), not _marker(text, last, False)
    unsupported_lead = bool(lead and " ".join(_words(lead)) not in allowed)
    unsupported_tail = bool(tail and " ".join(_words(tail)) not in allowed)
    retained = all(_normal(x) in _normal(text) for x in controls)
    errors = set()
    if missing_lead:
        errors.update(("leading_marker_missing", "missing_boundary_token"))
    if missing_tail:
        errors.update(("trailing_marker_missing", "missing_boundary_token"))
    if unsupported_lead or unsupported_tail:
        errors.add("unsupported_label_added")
    if controls and not retained:
        errors.add("intentional_label_missing")
    return {
        "leading_error": missing_lead or unsupported_lead,
        "trailing_error": missing_tail or unsupported_tail,
        "unsupported_leading_label": unsupported_lead,
        "unsupported_trailing_label": unsupported_tail,
        "intentional_label_retained": retained,
        "errors": sorted(errors),
    }


def _seam_status(expected, observed):
    if not isinstance(observed, list) or len(observed) > 1000 or any(not isinstance(x, str) for x in observed):
        raise ValueError("seam markers must be a bounded string list")
    count = observed.count(expected)
    return "missing" if count == 0 else "duplicate" if count > 1 else "present" if len(observed) == 1 else "unexpected"


def endpoint_rows(cases):
    """Validate each endpoint window and derive errors from retained text markers."""
    cases = _list(cases, "cases")
    if not cases:
        raise ValueError("endpoint cases must not be empty")
    rows, seen = [], set()
    sample_keys = ("sample_rate", "total_samples", "window_start_sample", "window_end_sample")
    for index, raw in enumerate(cases):
        case = _dict(raw, f"case {index}")
        case_id = _string(case.get("case_id"), "case_id", MAX_ID)
        if case_id in seen:
            raise ValueError(f"duplicate endpoint case_id: {case_id}")
        seen.add(case_id)
        split_id = _string(case.get("split_id"), "split_id", MAX_ID)
        window_id = _string(case.get("window_id", case_id), "window_id", MAX_ID)
        voice = _string(case.get("voice"), "voice", MAX_ID)
        silence = _number(case.get("preceding_silence_ms"), "preceding_silence_ms", minimum=0)
        rate = _number(case.get("rate_wpm"), "rate_wpm", positive=True)

        sample_values = [case.get(key) for key in sample_keys]
        if any(x is not None for x in sample_values):
            if any(isinstance(x, bool) or not isinstance(x, int) for x in sample_values):
                raise ValueError("sample window fields must be integers supplied together")
            sample_rate, total, start_sample, end_sample = sample_values
            if sample_rate <= 0 or total <= 0 or start_sample < 0 or end_sample <= start_sample or end_sample > total:
                raise ValueError("invalid sample window")
            start, end = start_sample / sample_rate, end_sample / sample_rate
            if "window_start_s" in case and abs(_number(case["window_start_s"], "window_start_s", 0) - start) > 0.5 / sample_rate:
                raise ValueError("sample and start seconds disagree")
            if "window_end_s" in case and abs(_number(case["window_end_s"], "window_end_s", positive=True) - end) > 0.5 / sample_rate:
                raise ValueError("sample and end seconds disagree")
        else:
            start = _number(case.get("window_start_s"), "window_start_s", 0)
            end = _number(case.get("window_end_s"), "window_end_s", positive=True)
            if end <= start:
                raise ValueError("window end must follow start")

        first = _string(case.get("expected_first_token"), "expected_first_token", 256)
        last = _string(case.get("expected_last_token"), "expected_last_token", 256)
        base_text = _string(case.get("baseline_text"), "baseline_text", empty=True)
        candidate_text = _string(case.get("candidate_text"), "candidate_text", empty=True)
        supported = [_string(x, "supported label", 256) for x in _list(case.get("supported_labels", []), "supported_labels", 100)]
        controls = [_string(x, "intentional marker", 256) for x in _list(case.get("intentional_marker_controls", []), "controls", 100)]
        base = _endpoint_observation(base_text, first, last, supported, controls)
        candidate = _endpoint_observation(candidate_text, first, last, supported, controls)
        base_hash, candidate_hash = case.get("baseline_config_sha256"), case.get("candidate_config_sha256")
        if not _hash(base_hash) or not _hash(candidate_hash):
            raise ValueError("config hashes must be SHA-256 hex")
        base_ms = _number(case.get("baseline_finalize_ms"), "baseline_finalize_ms", positive=True)
        candidate_ms = _number(case.get("candidate_finalize_ms"), "candidate_finalize_ms", positive=True)
        row = {
            "case_id": case_id, "split_id": split_id, "window_id": window_id, "voice": voice,
            "preceding_silence_ms": silence, "rate_wpm": rate, "window_start_s": start, "window_end_s": end,
            "expected_first_token": first, "expected_last_token": last,
            "supported_labels": supported, "intentional_marker_controls": controls,
            "baseline_text": base_text, "candidate_text": candidate_text,
            "baseline_config_sha256": base_hash.casefold(), "candidate_config_sha256": candidate_hash.casefold(),
            "baseline_finalize_ms": base_ms, "candidate_finalize_ms": candidate_ms,
            "baseline_leading_error": base["leading_error"], "candidate_leading_error": candidate["leading_error"],
            "baseline_trailing_error": base["trailing_error"], "candidate_trailing_error": candidate["trailing_error"],
            "leading_error": candidate["leading_error"], "trailing_error": candidate["trailing_error"],
            "baseline_endpoint_errors": base["errors"], "candidate_endpoint_errors": candidate["errors"],
            "candidate_unsupported_leading_label": candidate["unsupported_leading_label"],
            "candidate_unsupported_trailing_label": candidate["unsupported_trailing_label"],
            "intentional_label_retained": candidate["intentional_label_retained"], "overlap": None,
        }
        if sample_values[0] is not None:
            row.update(dict(zip(sample_keys, sample_values)))
        for key in ("keep_from_s", "keep_to_s"):
            if key in case:
                row[key] = None if case[key] is None else _number(case[key], key, 0)
        overlap = case.get("overlap")
        if overlap is not None:
            overlap = _dict(overlap, "overlap")
            side = overlap.get("side")
            left, right = _number(overlap.get("start_s"), "overlap start", 0), _number(overlap.get("end_s"), "overlap end", positive=True)
            if side not in ("left", "right") or left < start or right > end or right <= left:
                raise ValueError("invalid overlap bounds or side")
            row["overlap"] = {"overlap_id": _string(overlap.get("overlap_id"), "overlap_id", MAX_ID),
                              "side": side, "start_s": left, "end_s": right}
        seam = case.get("seam_marker")
        if seam is not None:
            seam = _dict(seam, "seam_marker")
            expected = _string(seam.get("expected"), "seam marker", MAX_ID)
            observed = seam.get("candidate_observed", seam.get("observed"))
            row.update({
                "seam_marker_expected": expected, "seam_marker_observed": list(observed),
                "seam_marker_status": _seam_status(expected, observed),
                "baseline_seam_marker_status": _seam_status(expected, seam["baseline_observed"])
                    if "baseline_observed" in seam else "unknown",
            })
        else:
            row.update({"seam_marker_status": "not_applicable", "baseline_seam_marker_status": "not_applicable"})
        rows.append(row)
    return rows


def _codes(row, key):
    values = _list(row.get(key, []), key, 100)
    result = set()
    for value in values:
        code = re.sub(r"[^a-z0-9_]+", "_", _string(value, "error code", 128).casefold()).strip("_")
        result.add(ERROR_ALIASES.get(code, code))
    return result


def _seam_errors(status):
    if status == "duplicate":
        return {"seam_token_repeated"}
    if status == "missing":
        return {"missing_boundary_token"}
    return set()


def _seam_marker_statuses(value, key):
    markers = _list(value, key, 1000)
    result = {}
    for raw in markers:
        marker = _dict(raw, key)
        source_sample = marker.get("source_sample")
        if isinstance(source_sample, bool) or not isinstance(source_sample, int) or source_sample < 0:
            raise ValueError("invalid seam marker source sample")
        word = _string(marker.get("word"), "seam marker word", 256).casefold()
        status = marker.get("status")
        if status not in ("retained", "missing", "duplicate"):
            raise ValueError("invalid seam marker status")
        identity = (source_sample, word)
        if identity in result:
            raise ValueError("duplicate seam marker identity")
        result[identity] = status
    return result


def _timestamp(value):
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)
    except ValueError:
        return None


def _exception_errors(package, evaluation_ids):
    result, seen = set(), set()
    exceptions = package.get("baseline_exceptions", [])
    if not isinstance(exceptions, list) or len(exceptions) > 1000:
        return {"invalid_baseline_exceptions"}
    run_at = _timestamp(package.get("run_completed_at"))
    for item in exceptions:
        if not isinstance(item, dict):
            result.add("invalid_baseline_exception")
            continue
        case_id, code = item.get("case_id"), item.get("error_code")
        if not isinstance(case_id, str) or case_id not in evaluation_ids or not isinstance(code, str):
            result.add("invalid_baseline_exception")
            continue
        if (case_id, code) in seen:
            result.add("duplicate_baseline_exception")
        seen.add((case_id, code))
        expires, created = _timestamp(item.get("expires_at")), _timestamp(item.get("created_at"))
        if item.get("stale") is True or run_at is None or expires is None or expires <= run_at:
            result.add("stale_baseline_exception")
        if item.get("post_run") is True or run_at is None or created is None or created > run_at:
            result.add("post_run_baseline_exception")
        if item.get("baseline_artifact_sha256") not in (None, package.get("baseline_artifact_sha256")):
            result.add("stale_baseline_exception")
    return result


def captured_promotion_rows(grid, case_ids, candidate_arm):
    """Build promotion rows from the worker's real per-case endpoint comparisons."""
    if not isinstance(grid, dict) or len(grid) > MAX_CASES:
        raise ValueError("invalid captured comparison grid")
    case_ids = _list(case_ids, "case_ids")
    candidate_arm = _string(candidate_arm, "candidate_arm", MAX_ID)
    rows = []
    for raw_case_id in case_ids:
        case_id = _string(raw_case_id, "case_id", MAX_ID)
        captured = _dict(grid.get(case_id), "captured case")
        baseline = _dict(captured.get("baseline"), "baseline capture")
        candidate = _dict(captured.get(candidate_arm), "candidate capture")
        endpoint = candidate.get("endpoint_comparison")
        if not isinstance(endpoint, dict):
            raise ValueError("captured candidate is missing its endpoint comparison")
        baseline_endpoint_errors = _list(
            endpoint.get("baseline_endpoint_errors"), "baseline_endpoint_errors", 100
        )
        candidate_endpoint_errors = _list(
            endpoint.get("candidate_endpoint_errors"), "candidate_endpoint_errors", 100
        )
        rows.append({
            "case_id": case_id, "split": "evaluation",
            "baseline_exact": baseline.get("exact"),
            "candidate_exact": candidate.get("exact"),
            "baseline_errors": baseline.get("errors"),
            "candidate_errors": candidate.get("errors"),
            "baseline_endpoint_errors": baseline_endpoint_errors,
            "candidate_endpoint_errors": candidate_endpoint_errors,
            "baseline_seam_markers": _list(
                baseline.get("seam_markers", []), "baseline_seam_markers", 1000
            ),
            "candidate_seam_markers": _list(
                candidate.get("seam_markers", []), "candidate_seam_markers", 1000
            ),
        })
    return rows


def promotion_decision(package):
    """Reject score, meaning, endpoint, or split regressions; preserve baseline selection."""
    reasons = set() if isinstance(package, dict) else {"invalid_package"}
    package = package if isinstance(package, dict) else {}
    baseline_hash = package.get("baseline_artifact_sha256")
    baseline_available = _hash(baseline_hash)
    if not baseline_available:
        reasons.add("invalid_baseline_artifact")

    def ids(key):
        values = _list(package.get(key), key)
        return [_string(value, key, MAX_ID) for value in values]

    try:
        tuning_ids, evaluation_ids = ids("tuning_case_ids"), ids("evaluation_case_ids")
        candidate_ids = ids("candidate_evaluation_case_ids")
    except ValueError:
        tuning_ids, evaluation_ids, candidate_ids = [], [], []
        reasons.add("invalid_split_ids")
    affected = set()
    for values, code in ((tuning_ids, "duplicate_tuning_case_id"),
                         (evaluation_ids, "duplicate_evaluation_case_id"),
                         (candidate_ids, "duplicate_candidate_case_id")):
        if len(values) != len(set(values)):
            reasons.add(code)
            affected.update(x for x in values if values.count(x) > 1)
    evaluation, tuning, candidate = set(evaluation_ids), set(tuning_ids), set(candidate_ids)
    contamination = tuning & (evaluation | candidate) | (candidate - evaluation)
    if contamination:
        reasons.add("holdout_contamination")
        affected.update(contamination)
    missing = evaluation - candidate
    if missing:
        reasons.add("evaluation_coverage")
        affected.update(missing)
    if not evaluation_ids:
        reasons.add("empty_evaluation")
    if not tuning_ids:
        reasons.add("empty_tuning")

    rows = package.get("rows")
    if not isinstance(rows, list) or len(rows) > MAX_CASES:
        rows = []
        reasons.add("invalid_scored_rows")
    row_by_id = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("case_id"), str):
            reasons.add("invalid_scored_row")
            continue
        case_id = row["case_id"]
        if case_id in row_by_id:
            reasons.add("duplicate_scored_case_id")
            affected.add(case_id)
            continue
        row_by_id[case_id] = row
        if row.get("split") != "evaluation":
            reasons.add("row_outside_evaluation")
            affected.add(case_id)
    missing_rows, extra_rows = evaluation - set(row_by_id), set(row_by_id) - evaluation
    if missing_rows:
        reasons.add("evaluation_coverage")
        affected.update(missing_rows)
    if extra_rows:
        reasons.add("row_outside_evaluation")
        affected.update(extra_rows)

    base_count = candidate_count = 0
    for case_id in evaluation_ids:
        row = row_by_id.get(case_id)
        if row is None:
            continue
        base, candidate_match = row.get("baseline_exact"), row.get("candidate_exact")
        if type(base) is not bool or type(candidate_match) is not bool:
            reasons.add("invalid_exact_match_observation")
            affected.add(case_id)
            continue
        base_count += int(base)
        candidate_count += int(candidate_match)
        try:
            base_errors = _codes(row, "baseline_errors")
            candidate_errors = _codes(row, "candidate_errors")
            old_endpoint = _codes(row, "baseline_endpoint_errors")
            new_endpoint = _codes(row, "candidate_endpoint_errors")
            old_seam_markers = _seam_marker_statuses(
                row.get("baseline_seam_markers", []), "baseline_seam_markers"
            )
            new_seam_markers = _seam_marker_statuses(
                row.get("candidate_seam_markers", []), "candidate_seam_markers"
            )
        except ValueError:
            reasons.add("invalid_error_observation")
            affected.add(case_id)
            continue
        if row.get("candidate_leading_error") is True and row.get("baseline_leading_error") is not True:
            new_endpoint.add("leading_marker_missing")
        if row.get("candidate_trailing_error") is True and row.get("baseline_trailing_error") is not True:
            new_endpoint.add("trailing_marker_missing")
        new_endpoint.update(_seam_errors(row.get("seam_marker_status")))
        baseline_seam_status = row.get("baseline_seam_marker_status")
        if baseline_seam_status not in (None, "unknown", "not_applicable"):
            old_endpoint.update(_seam_errors(baseline_seam_status))
        delta = new_endpoint - old_endpoint
        seam_markers_paired = (
            ("baseline_seam_markers" in row) == ("candidate_seam_markers" in row)
        )
        if not seam_markers_paired or old_seam_markers.keys() != new_seam_markers.keys():
            reasons.add("invalid_seam_marker_observation")
            affected.add(case_id)
        marker_regressions = {
            "seam_marker_" + status
            for marker_id, status in new_seam_markers.items()
            if status in ("missing", "duplicate") and old_seam_markers.get(marker_id) != status
        }
        new_errors = candidate_errors - base_errors
        if delta:
            reasons.update(delta)
            reasons.add("endpoint_regression")
        if marker_regressions:
            reasons.update(marker_regressions)
            reasons.add("endpoint_regression")
        if new_errors:
            reasons.update(new_errors)
        if delta or marker_regressions or new_errors or (base and not candidate_match):
            affected.add(case_id)
        if base and not candidate_match:
            reasons.add("exact_match_regression")

    if candidate_count <= base_count:
        reasons.add("no_improvement")
    if candidate_count < base_count:
        reasons.add("exact_match_regression")
    reasons.update(_exception_errors(package, evaluation_ids))
    validation = package.get("split_validation")
    if validation is not None and (
        not isinstance(validation, dict) or validation.get("valid") is not True
        or validation.get("errors") not in ([], None)
    ):
        reasons.add("split_integrity_invalid")

    baseline_result = package.get("baseline_result")
    if baseline_available and isinstance(baseline_result, dict):
        result_hash = baseline_result.get("artifact_sha256")
        if result_hash is not None and result_hash != baseline_hash:
            baseline_available = False
            reasons.add("baseline_identity_mismatch")
    request = package.get("requested_selection")
    if request is not None and request not in ("candidate", "baseline"):
        reasons.add("invalid_selection_request")
    decision = "eligible_for_review" if not reasons else "reject"
    selected_hash = baseline_hash.casefold() if baseline_available else None
    result = {
        "decision": decision,
        "exact_match_counts": {"baseline": base_count, "candidate": candidate_count,
                               "denominator": len(evaluation_ids)},
        "evaluation_case_ids": evaluation_ids,
        "affected_case_ids": sorted(affected),
        "reason_codes": sorted(reasons),
        "baseline_option_available": baseline_available,
        "baseline_artifact_sha256": baseline_hash.casefold() if _hash(baseline_hash) else baseline_hash,
        "selected_source": "baseline" if baseline_available else None,
        "selected_artifact_sha256": selected_hash,
        "selected_identity_valid": baseline_available,
    }
    if baseline_available and baseline_result is not None:
        result["selected_result"] = baseline_result
    if request is not None:
        result["requested_selection"] = request
    return result


__all__ = ["captured_promotion_rows", "endpoint_rows", "promotion_decision", "qualify", "score_text", "validate_split"]

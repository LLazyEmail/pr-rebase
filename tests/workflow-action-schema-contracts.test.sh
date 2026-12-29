#!/usr/bin/env bash
# Contract tests for workflow and composite-action schemas, permissions, pinned
# references, and release scripts. Release scripts run only in temporary repos.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

py=python3
if ! python3 -c 'import yaml' 2>/dev/null; then
  python3 -m venv "$tmp/venv" >/dev/null
  "$tmp/venv/bin/pip" install --quiet 'pyyaml==6.0.2'
  py="$tmp/venv/bin/python"
fi

PR_REBASE_ROOT="$root" "$py" - <<'PY'
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

import yaml

ROOT = pathlib.Path(os.environ["PR_REBASE_ROOT"])
OWN = "LLazyEmail/pr-rebase"


class UniqueLoader(yaml.SafeLoader):
    pass


def construct_mapping(loader, node, deep=False):
    seen = set()
    for key_node, _ in node.value:
        if key_node.tag == "tag:yaml.org,2002:merge":
            continue
        key = loader.construct_object(key_node, deep=deep)
        try:
            duplicate = key in seen
        except TypeError as exc:
            raise yaml.YAMLError("unhashable YAML mapping key") from exc
        if duplicate:
            raise yaml.YAMLError(f"duplicate key {key!r} at line {key_node.start_mark.line + 1}")
        seen.add(key)
    return loader.construct_mapping(node, deep=deep)


UniqueLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, construct_mapping)


def parse(text):
    data = yaml.load(text, Loader=UniqueLoader)
    if not isinstance(data, dict):
        raise ValueError("YAML document must be a mapping")
    if True in data and "on" not in data:  # YAML 1.1 reads the unquoted key on as True.
        data["on"] = data.pop(True)
    return data


def load(relative, root=ROOT):
    return parse((root / relative).read_text(encoding="utf-8"))


def discover(pattern):
    return sorted(p.relative_to(ROOT).as_posix() for p in ROOT.glob(pattern) if p.is_file())


WORKFLOW_FILES = sorted(discover(".github/workflows/*.yml") + discover(".github/workflows/*.yaml"))
ACTION_FILES = sorted(set(
    discover("action.yml") + discover("action.yaml")
    + discover("actions/**/action.yml") + discover("actions/**/action.yaml")
))
EXAMPLE_FILES = sorted(discover("examples/*.yml") + discover("examples/*.yaml"))
WORKFLOWS = {p: load(p) for p in WORKFLOW_FILES}
ACTIONS = {p: load(p) for p in ACTION_FILES}
EXAMPLES = {p: load(p) for p in EXAMPLE_FILES}
MANIFEST = load("workflows.manifest.yml")


def mapping(value):
    return {} if value is None else value


def events(doc):
    on = doc.get("on")
    if isinstance(on, str):
        return {on: {}}
    if isinstance(on, list):
        return {event: {} for event in on}
    if isinstance(on, dict):
        return {event: mapping(config) for event, config in on.items()}
    raise ValueError("workflow must declare on")


def call_of(doc):
    return events(doc)["workflow_call"]


def walk(value):
    if isinstance(value, dict):
        for v in value.values():
            yield from walk(v)
    elif isinstance(value, list):
        for item in value:
            yield from walk(item)
    elif isinstance(value, str):
        yield value


def text_of(value):
    return "\n".join(walk(value))


def uses_of(value):
    if isinstance(value, dict):
        for k, v in value.items():
            if k == "uses":
                yield v
            else:
                yield from uses_of(v)
    elif isinstance(value, list):
        for item in value:
            yield from uses_of(item)


def expressions(value):
    """Return expression bodies, including the implicit expression in if."""
    if isinstance(value, dict):
        for k, v in value.items():
            if k == "if" and isinstance(v, str) and "${{" not in v:
                yield v
            else:
                yield from expressions(v)
    elif isinstance(value, list):
        for item in value:
            yield from expressions(item)
    elif isinstance(value, str):
        yield from re.findall(r"\$\{\{(.*?)}}", value, flags=re.S)


def context_refs(value, context):
    found = set()
    for expr in expressions(value):
        without_strings = re.sub(r"'(?:[^']|'')*'", "", expr)
        found.update(re.findall(r"(?<![\w.-])" + context + r"\.([A-Za-z_][\w-]*)", without_strings))
    return found


def expr(value):
    return "${{ " + value + " }}"


def resolve(ref, kind):
    """Resolve a local or own-repository reference to its metadata file."""
    if ref.startswith("./"):
        target = ref[2:]
    elif ref.startswith(OWN + "/"):
        target = ref[len(OWN) + 1:].rsplit("@", 1)[0]
    else:
        return None
    candidate = (ROOT / target).resolve()
    if candidate != ROOT.resolve() and ROOT.resolve() not in candidate.parents:
        raise ValueError(f"reference escapes repository: {ref}")
    files = [candidate] if kind == "workflow" else [candidate / "action.yml", candidate / "action.yaml"]
    for file in files:
        if file.is_file():
            return file.relative_to(ROOT.resolve()).as_posix()
    raise ValueError(f"reference does not exist: {ref}")


def check_reference(ref):
    if not isinstance(ref, str) or not ref:
        raise ValueError(f"invalid uses reference: {ref!r}")
    if ref.startswith("./"):
        kind = "workflow" if ref.startswith("./.github/workflows/") else "action"
        resolve(ref, kind)
        return
    if ref.startswith("docker://"):
        if not re.fullmatch(r"docker://.+@sha256:[0-9a-f]{64}", ref):
            raise ValueError(f"container action must use a digest: {ref}")
        return
    if "@" not in ref:
        raise ValueError(f"unpinned reference: {ref}")
    target, version = ref.rsplit("@", 1)
    if ref.startswith(OWN + "/"):
        kind = "workflow" if target.startswith(OWN + "/.github/workflows/") else "action"
        resolve(ref, kind)
        # main keeps @main; tag-release.yml rewrites it to the release tag.
        if version != "main" and not re.fullmatch(r"v\d+\.\d+\.\d+|[0-9a-f]{40}", version):
            raise ValueError(f"own reference must use @main or an exact release: {ref}")
        return
    if not re.fullmatch(r"[\w.-]+/[\w.-]+(?:/[\w./-]+)?", target) or not re.fullmatch(r"[0-9a-f]{40}", version):
        raise ValueError(f"third-party reference must use a full commit SHA: {ref}")


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def normalized(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def check_action_step(test, action, step):
    inputs = mapping(action.get("inputs"))
    passed = mapping(step.get("with"))
    test.assertLessEqual(set(passed), set(inputs))
    for name, spec in inputs.items():
        if spec.get("required") and "default" not in spec:
            test.assertIn(name, passed)


def check_outputs(test, label, outputs, available):
    """Check that output declarations point to existing jobs or steps."""
    for name, spec in mapping(outputs).items():
        with test.subTest(file=label, output=name):
            test.assertIsInstance(spec, dict)
            test.assertTrue(nonempty(spec.get("description")), name)
            test.assertTrue(nonempty(spec.get("value")), name)
            refs = re.findall(r"(?:jobs|steps)\.([\w-]+)\.outputs\.([\w-]+)", spec["value"])
            test.assertTrue(refs, f"{label}: output {name} must reference a job or step output")
            for owner, output in refs:
                test.assertIn(owner, available, f"{label}: {name}")
                if available[owner] is not None:
                    test.assertIn(output, available[owner], f"{label}: {name}")


class WorkflowSchemaTests(unittest.TestCase):
    def test_all_yaml_documents_are_mappings_without_duplicate_keys(self):
        self.assertTrue(WORKFLOW_FILES)
        self.assertTrue(ACTION_FILES)
        files = sorted(set(discover("**/*.yml") + discover("**/*.yaml")))
        for file in files:
            if file.startswith(".git/"):
                continue
            with self.subTest(file=file):
                self.assertIsInstance(load(file), dict)

    def test_parser_rejects_malformed_duplicate_and_nonmapping_yaml(self):
        for text in ("jobs: [", "on: push\njobs: {}\njobs: {}", "- just a list", ""):
            with self.subTest(text=text):
                with self.assertRaises((yaml.YAMLError, ValueError)):
                    parse(text)
        self.assertEqual(events(parse("on: push")), {"push": {}})

    def test_workflows_declare_triggers_and_well_formed_jobs(self):
        for file, doc in {**WORKFLOWS, **EXAMPLES}.items():
            with self.subTest(file=file):
                self.assertTrue(nonempty(doc.get("name")))
                self.assertTrue(events(doc))
                self.assertIsInstance(doc.get("jobs"), dict)
                self.assertTrue(doc["jobs"])
                for job_id, job in doc["jobs"].items():
                    self.assertRegex(job_id, r"^[A-Za-z_][A-Za-z0-9_-]*$")
                    self.assertIsInstance(job, dict)
                    if "uses" in job:
                        self.assertNotIn("steps", job)
                        self.assertNotIn("runs-on", job)
                    else:
                        self.assertTrue(job.get("runs-on"))
                        self.assertIsInstance(job.get("steps"), list)
                        self.assertTrue(job["steps"])
                        for step in job["steps"]:
                            self.assertIsInstance(step, dict)
                            self.assertEqual(int("uses" in step) + int("run" in step), 1, step)
                    if "timeout-minutes" in job:
                        self.assertIsInstance(job["timeout-minutes"], int)
                        self.assertGreater(job["timeout-minutes"], 0)

    def test_permissions_are_explicit_and_limited_to_each_workflow(self):
        expected = {
            ".github/workflows/ci.yml": {"contents": "read"},
            ".github/workflows/self-test.yml": {"contents": "read"},
            ".github/workflows/validate-changelog-entries.yml": {"contents": "read", "pull-requests": "read"},
            ".github/workflows/release.yml": {"contents": "write"},
            ".github/workflows/tag-release.yml": {"contents": "write"},
            ".github/workflows/release-changelog-pr.yml": {"contents": "write", "pull-requests": "write"},
        }
        for entry in MANIFEST["workflows"]:
            expected[f".github/workflows/{entry['file']}.yml"] = entry["permissions"]
        for entry in MANIFEST["aliases"]:
            expected[f".github/workflows/{entry['short']}.yml"] = entry["permissions"]
        self.assertEqual(set(WORKFLOWS), set(expected), "new workflows need an explicit permission contract")
        ranks = {"none": 0, "read": 1, "write": 2}
        for file, doc in {**WORKFLOWS, **EXAMPLES}.items():
            with self.subTest(file=file):
                self.assertIn("permissions", doc)
                self.assertIsInstance(doc["permissions"], dict)
                if file in expected:
                    self.assertEqual(doc["permissions"], expected[file])
                for perms in [doc["permissions"]] + [
                    j["permissions"] for j in doc["jobs"].values() if "permissions" in j
                ]:
                    self.assertIsInstance(perms, dict)
                    for scope, level in perms.items():
                        self.assertIn(level, ranks)
                        self.assertLessEqual(
                            ranks[level], ranks[doc["permissions"].get(scope, "none")], f"{file}: {scope}"
                        )
        for file in (
            ".github/workflows/ci.yml",
            ".github/workflows/self-test.yml",
            ".github/workflows/validate-changelog-entries.yml",
        ):
            self.assertTrue(all(level == "read" for level in WORKFLOWS[file]["permissions"].values()))

    def test_pr_workflows_do_not_use_privileged_triggers_or_persist_credentials(self):
        for file, doc in WORKFLOWS.items():
            with self.subTest(file=file):
                on = events(doc)
                self.assertNotIn("pull_request_target", on)
                self.assertNotIn("workflow_run", on)
                if "pull_request" in on:
                    self.assertFalse(context_refs(doc, "secrets"), "PR validation must not need secrets")
                    for job in doc["jobs"].values():
                        for step in job.get("steps", []):
                            if str(step.get("uses", "")).startswith("actions/checkout@"):
                                self.assertIs(mapping(step.get("with")).get("persist-credentials"), False)
                write = any(v == "write" for v in doc["permissions"].values())
                if write and "workflow_call" not in on:
                    if "push" in on:
                        self.assertEqual(on["push"].get("branches"), ["main"], file)
                    self.assertLessEqual(set(on), {"push", "release", "workflow_dispatch"}, file)


class ReusableWorkflowTests(unittest.TestCase):
    def test_workflow_call_declarations_have_consistent_types(self):
        types = {"string": str, "boolean": bool, "number": (int, float)}
        reusable = {f: d for f, d in WORKFLOWS.items() if "workflow_call" in events(d)}
        declared = {f".github/workflows/{e['file']}.yml" for e in MANIFEST["workflows"]}
        declared |= {f".github/workflows/{e['short']}.yml" for e in MANIFEST["aliases"]}
        self.assertEqual(set(reusable), declared)
        for file, doc in reusable.items():
            call = call_of(doc)
            self.assertLessEqual(set(call), {"inputs", "outputs", "secrets"}, file)
            for name, spec in mapping(call.get("inputs")).items():
                with self.subTest(file=file, input=name):
                    self.assertIsInstance(spec, dict)
                    self.assertTrue(nonempty(spec.get("description")))
                    self.assertIn(spec.get("type"), types)
                    if "required" in spec:
                        self.assertIsInstance(spec["required"], bool)
                    if "default" in spec:
                        value = spec["default"]
                        self.assertIsInstance(value, types[spec["type"]])
                        if spec["type"] == "number":
                            self.assertNotIsInstance(value, bool)
            for name, spec in mapping(call.get("secrets")).items():
                with self.subTest(file=file, secret=name):
                    self.assertRegex(name, r"^[A-Za-z_][A-Za-z0-9_]*$")
                    self.assertNotEqual(name, "GITHUB_TOKEN")
                    if spec:
                        self.assertTrue(nonempty(spec.get("description")))
                        self.assertIsInstance(spec.get("required", False), bool)
            available = {}
            for job_id, job in doc["jobs"].items():
                if "uses" in job:
                    target = resolve(job["uses"], "workflow")
                    available[job_id] = mapping(call_of(load(target)).get("outputs")) if target else None
                else:
                    available[job_id] = mapping(job.get("outputs"))
            check_outputs(self, file, call.get("outputs"), available)

    def test_output_check_detects_missing_job_outputs(self):
        available = {"build": {"result": "value"}}
        check_outputs(self, "fixture", {
            "ok": {"description": "Result", "value": expr("jobs.build.outputs.result")}
        }, available)
        for value in ("jobs.missing.outputs.result", "jobs.build.outputs.missing", "literal"):
            class Probe(unittest.TestCase):
                def runTest(inner):
                    check_outputs(inner, "fixture", {
                        "bad": {
                            "description": "Result",
                            "value": value if value == "literal" else expr(value),
                        }
                    }, available)

            result = unittest.TestResult()
            Probe().run(result)
            with self.subTest(value=value):
                self.assertEqual(len(result.failures), 1)
                self.assertFalse(result.errors)

    def test_reusable_expressions_use_only_declared_inputs_and_secrets(self):
        for file, doc in WORKFLOWS.items():
            if "workflow_call" not in events(doc):
                continue
            with self.subTest(file=file):
                call = call_of(doc)
                self.assertEqual(context_refs(doc["jobs"], "inputs"), set(mapping(call.get("inputs"))))
                self.assertEqual(
                    context_refs(doc["jobs"], "secrets") - {"GITHUB_TOKEN"},
                    set(mapping(call.get("secrets"))),
                )

    def test_internal_and_example_calls_match_callee_contracts(self):
        checked = 0
        types = {"string": str, "boolean": bool, "number": (int, float)}
        for file, doc in {**WORKFLOWS, **EXAMPLES}.items():
            for job_id, job in doc["jobs"].items():
                if "uses" not in job:
                    continue
                with self.subTest(file=file, job=job_id):
                    checked += 1
                    target = resolve(job["uses"], "workflow")
                    self.assertIsNotNone(target)
                    callee = load(target)
                    self.assertIn("workflow_call", events(callee))
                    call = call_of(callee)
                    inputs = mapping(call.get("inputs"))
                    passed = mapping(job.get("with"))
                    self.assertLessEqual(set(passed), set(inputs))
                    for name, spec in inputs.items():
                        if spec.get("required"):
                            self.assertIn(name, passed)
                        if name in passed and not (isinstance(passed[name], str) and "${{" in passed[name]):
                            value = passed[name]
                            self.assertIsInstance(value, types[spec["type"]], name)
                            if spec["type"] == "number":
                                self.assertNotIsInstance(value, bool)
                    secrets = mapping(call.get("secrets"))
                    supplied = mapping(job.get("secrets"))
                    if supplied != "inherit":
                        self.assertIsInstance(supplied, dict)
                        self.assertLessEqual(set(supplied), set(secrets))
                        for name, spec in secrets.items():
                            if spec and spec.get("required"):
                                self.assertIn(name, supplied)
                    self.assertEqual(job.get("permissions", doc["permissions"]), callee["permissions"])
        self.assertGreater(checked, 0)

    def test_short_aliases_forward_the_complete_interface(self):
        self.assertTrue(MANIFEST["aliases"])
        for alias in MANIFEST["aliases"]:
            short = WORKFLOWS[f".github/workflows/{alias['short']}.yml"]
            long_file = f".github/workflows/{alias['long']}.yml"
            long = WORKFLOWS[long_file]
            with self.subTest(alias=alias["short"]):
                self.assertEqual(call_of(short), call_of(long))
                job = short["jobs"][alias["job"]]
                self.assertEqual(resolve(job["uses"], "workflow"), long_file)
                self.assertEqual(
                    mapping(job.get("with")),
                    {n: expr("inputs." + n) for n in mapping(call_of(long).get("inputs"))},
                )
                self.assertEqual(
                    mapping(job.get("secrets")),
                    {n: expr("secrets." + n) for n in mapping(call_of(long).get("secrets"))},
                )

    def test_example_dispatch_inputs_are_declared(self):
        self.assertTrue(EXAMPLES)
        for file, doc in EXAMPLES.items():
            with self.subTest(file=file):
                declared = set()
                for event in ("workflow_dispatch", "workflow_call"):
                    declared.update(mapping(events(doc).get(event, {}).get("inputs")))
                self.assertLessEqual(context_refs(doc["jobs"], "inputs"), declared)

    def test_reusable_defaults_match_the_actions_they_forward_to(self):
        for entry in MANIFEST["workflows"]:
            file = f".github/workflows/{entry['file']}.yml"
            doc = WORKFLOWS[file]
            declared = mapping(call_of(doc).get("inputs"))
            action = ACTIONS[f"actions/{entry['inputs-from-action']}/action.yml"]
            action_inputs = mapping(action.get("inputs"))
            with self.subTest(file=file):
                self.assertEqual(set(declared), set(entry["inputs"]))
                hidden = set(entry.get("not-exposed", []))
                self.assertFalse(set(declared) & hidden)
                self.assertEqual(set(declared) | hidden, set(action_inputs))
                forwarded = {}
                for job in doc["jobs"].values():
                    for step in job.get("steps", []):
                        if "uses" not in step:
                            continue
                        target = resolve(step["uses"], "action")
                        if target:
                            check_action_step(self, ACTIONS[target], step)
                        if target == f"actions/{entry['inputs-from-action']}/action.yml":
                            forwarded.update(mapping(step.get("with")))
                for name, spec in declared.items():
                    self.assertEqual(spec["type"], entry["inputs"][name])
                    self.assertEqual(forwarded.get(name), expr("inputs." + name))
                    self.assertEqual(normalized(spec["default"]), normalized(action_inputs[name]["default"]), name)

    def test_step_and_job_dependencies_exist_and_are_acyclic(self):
        for file, doc in WORKFLOWS.items():
            jobs = doc["jobs"]
            dependencies = {}
            for job_id, job in jobs.items():
                needs = job.get("needs", [])
                needs = [needs] if isinstance(needs, str) else needs
                dependencies[job_id] = needs
                with self.subTest(file=file, job=job_id):
                    self.assertLessEqual(set(needs), set(jobs))
                    previous = set()
                    for step in job.get("steps", []):
                        refs = set(re.findall(r"steps\.([\w-]+)\.", "\n".join(expressions(step))))
                        self.assertLessEqual(refs, previous, "steps may only reference earlier step ids")
                        if "id" in step:
                            self.assertNotIn(step["id"], previous)
                            previous.add(step["id"])
                    output_refs = set(re.findall(
                        r"steps\.([\w-]+)\.", "\n".join(expressions(mapping(job.get("outputs"))))
                    ))
                    self.assertLessEqual(output_refs, previous)
                    for dep, output in re.findall(
                        r"needs\.([\w-]+)\.outputs\.([\w-]+)", "\n".join(expressions(job))
                    ):
                        self.assertIn(dep, needs)
                        dependency = jobs[dep]
                        if "uses" in dependency:
                            target = resolve(dependency["uses"], "workflow")
                            outputs = mapping(call_of(load(target)).get("outputs")) if target else None
                        else:
                            outputs = mapping(dependency.get("outputs"))
                        if outputs is not None:
                            self.assertIn(output, outputs)
            visited = set()
            active = set()

            def visit(job_id):
                self.assertNotIn(job_id, active, f"{file}: cyclic job dependency at {job_id}")
                if job_id in visited:
                    return
                active.add(job_id)
                for dep in dependencies[job_id]:
                    visit(dep)
                active.remove(job_id)
                visited.add(job_id)

            for job_id in jobs:
                visit(job_id)

    def test_tag_release_step_outputs_are_produced_by_the_version_step(self):
        steps = WORKFLOWS[".github/workflows/tag-release.yml"]["jobs"]["tag"]["steps"]
        producer = next(s for s in steps if s.get("id") == "v")
        produced = set(re.findall(r'(?:echo\s+"?|^)([a-z_]+)=', producer["run"], flags=re.M))
        used = set(re.findall(r"steps\.v\.outputs\.([\w-]+)", text_of(steps)))
        self.assertTrue(used)
        self.assertLessEqual(used, produced)


class CompositeActionTests(unittest.TestCase):
    def test_composite_actions_have_valid_metadata_and_steps(self):
        for file, doc in ACTIONS.items():
            with self.subTest(file=file):
                self.assertTrue(nonempty(doc.get("name")))
                self.assertTrue(nonempty(doc.get("description")))
                self.assertNotIn("permissions", doc)
                runs = doc.get("runs")
                self.assertIsInstance(runs, dict)
                self.assertEqual(runs.get("using"), "composite")
                self.assertIsInstance(runs.get("steps"), list)
                self.assertTrue(runs["steps"])
                for name, spec in mapping(doc.get("inputs")).items():
                    self.assertIsInstance(spec, dict, name)
                    self.assertTrue(nonempty(spec.get("description")), name)
                    self.assertIsInstance(spec.get("required", False), bool, name)
                    if "default" in spec:
                        self.assertIsInstance(spec["default"], str, name)
                for step in runs["steps"]:
                    self.assertEqual(int("uses" in step) + int("run" in step), 1)
                    if "run" in step:
                        self.assertTrue(nonempty(step.get("shell")))

    def test_composite_inputs_and_outputs_are_consistent(self):
        for file, doc in ACTIONS.items():
            with self.subTest(file=file):
                body = {k: doc[k] for k in ("runs", "outputs") if k in doc}
                self.assertEqual(context_refs(body, "inputs"), set(mapping(doc.get("inputs"))))
                self.assertFalse(context_refs(body, "secrets"), "composite actions receive secrets through inputs")
                previous = set()
                for step in doc["runs"]["steps"]:
                    refs = set(re.findall(r"steps\.([\w-]+)\.", "\n".join(expressions(step))))
                    self.assertLessEqual(refs, previous)
                    if "id" in step:
                        self.assertNotIn(step["id"], previous)
                        previous.add(step["id"])
                    if "uses" in step:
                        target = resolve(step["uses"], "action")
                        if target:
                            check_action_step(self, ACTIONS[target], step)
                check_outputs(self, file, doc.get("outputs"), {step_id: None for step_id in previous})

    def test_root_action_preserves_nested_action_interface(self):
        root = ACTIONS["action.yml"]
        nested = ACTIONS["actions/auto-rebase/action.yml"]
        self.assertEqual(root["inputs"], nested["inputs"])
        self.assertEqual(set(mapping(root.get("outputs"))), set(mapping(nested.get("outputs"))))
        self.assertEqual(len(root["runs"]["steps"]), 1)
        step = root["runs"]["steps"][0]
        self.assertEqual(step["with"], {n: expr("inputs." + n) for n in nested["inputs"]})

    def test_composite_scripts_load_existing_files_and_environment_values(self):
        checked = 0
        for file, doc in ACTIONS.items():
            for step in doc["runs"]["steps"]:
                script = mapping(step.get("with")).get("script")
                if script is None:
                    continue
                checked += 1
                with self.subTest(file=file):
                    env = mapping(step.get("env"))
                    self.assertEqual(env.get("ACTION_PATH"), expr("github.action_path"))
                    modules = re.findall(r"require\(\x60\$\{process\.env\.ACTION_PATH\}/([^\x60]+)\x60\)", script)
                    self.assertTrue(modules)
                    for module in modules:
                        self.assertTrue((ROOT / file).parent.joinpath(module).is_file(), module)
                    used = set(re.findall(r"process\.env\.([A-Z_][A-Z0-9_]*)", script))
                    self.assertLessEqual(used, set(env))
        self.assertGreater(checked, 0)


class ReferencePinningTests(unittest.TestCase):
    def test_workflow_and_action_references_are_pinned_or_local(self):
        checked = 0
        versions = {}
        for file, doc in {**WORKFLOWS, **ACTIONS}.items():
            for ref in uses_of(doc):
                checked += 1
                with self.subTest(file=file, ref=ref):
                    check_reference(ref)
            for line in (ROOT / file).read_text(encoding="utf-8").splitlines():
                match = re.search(
                    r"^\s*(?:-\s*)?uses:\s*['\"]?([^'\"\s#]+@[0-9a-f]{40})['\"]?\s*(?:#\s*(.*))?$", line
                )
                if match:
                    with self.subTest(file=file, line=line.strip()):
                        ref, comment = match.groups()
                        self.assertRegex(comment or "", r"^v\d+\.\d+\.\d+$", "pinned actions need a version comment")
                        target, sha = ref.rsplit("@", 1)
                        if target in versions:
                            self.assertEqual(versions[target], sha, f"inconsistent pins for {target}")
                        versions[target] = sha
        self.assertGreater(checked, 0)

    def test_reference_check_rejects_mutable_or_missing_dependencies(self):
        invalid = [
            "actions/checkout@v4",
            "actions/checkout@main",
            "actions/checkout@1234567",
            "actions/checkout",
            "docker://alpine:latest",
            "./actions/does-not-exist",
            f"{OWN}/actions/does-not-exist@main",
            f"{OWN}/actions/auto-rebase@v1",
        ]
        for ref in invalid:
            with self.subTest(ref=ref):
                with self.assertRaises(ValueError):
                    check_reference(ref)
        for ref in ("actions/checkout@" + "a" * 40, "./actions/auto-rebase", f"{OWN}/actions/auto-rebase@main"):
            check_reference(ref)

    def test_inline_shell_scripts_have_valid_bash_syntax(self):
        checked = 0
        groups = []
        for file, doc in WORKFLOWS.items():
            for job_id, job in doc["jobs"].items():
                groups.append((f"{file}:{job_id}", job.get("steps", [])))
        for file, doc in ACTIONS.items():
            groups.append((file, doc["runs"]["steps"]))
        for label, steps in groups:
            for index, step in enumerate(steps):
                if "run" not in step or step.get("shell", "bash") != "bash":
                    continue
                checked += 1
                with self.subTest(file=label, step=index):
                    script = re.sub(r"\$\{\{.*?}}", "EXPRESSION", step["run"], flags=re.S)
                    result = subprocess.run(["bash", "-n"], input=script, text=True, capture_output=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
        self.assertGreater(checked, 0)

class ReleaseBehaviorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="pr-rebase-schema-")
        self.addCleanup(self.tmp.cleanup)
        self.base = pathlib.Path(self.tmp.name)
        self.repo = self.base / "repo"
        self.remote = self.base / "remote.git"
        self.bin = self.base / "bin"
        self.runner = self.base / "runner"
        for directory in (self.repo, self.bin, self.runner):
            directory.mkdir()
        self.env = {
            k: v for k, v in os.environ.items()
            if not k.startswith(("GIT_", "GH_", "GITHUB_")) and k not in ("BASH_ENV", "ENV")
        }
        self.env.update({
            "PATH": str(self.bin) + os.pathsep + os.environ.get("PATH", ""),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
            "RUNNER_TEMP": str(self.runner),
            "GITHUB_OUTPUT": str(self.runner / "output"),
            "GITHUB_STEP_SUMMARY": str(self.runner / "summary"),
            "FAKE_RELEASE_EXISTS": "false",
        })
        gh = self.bin / "gh"
        gh.write_text(
            "#!/usr/bin/env bash\n"
            'if [[ "$1 $2" == "release view" ]]; then\n'
            '  [[ "$FAKE_RELEASE_EXISTS" == "true" ]]\n'
            "  exit $?\n"
            "fi\n"
            'echo "unexpected gh invocation: $*" >&2\n'
            "exit 99\n",
            encoding="utf-8",
        )
        gh.chmod(0o755)
        for file in WORKFLOW_FILES + ACTION_FILES + discover("scripts/*"):
            dest = self.repo / file
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / file, dest)
        (self.repo / "CHANGELOG.md").write_text(
            "# Changelog\n\n## [Unreleased]\n\n## [2.3.4] - 2026-01-02\n\n"
            "### Fixed\n\n- Current fix\n\n## [2.3.3] - 2026-01-01\n\n- Previous fix\n",
            encoding="utf-8",
        )
        self.git("init", "-q", "--bare", "-b", "main", str(self.remote))
        self.git("init", "-q", "-b", "main")
        self.git("remote", "add", "origin", str(self.remote))
        self.git("add", ".")
        self.git("commit", "-q", "-m", "fixture")
        self.git("push", "-q", "origin", "main")
        self.initial = self.git("rev-parse", "HEAD")

    def run_cmd(self, args, ok=True, extra=None):
        env = dict(self.env)
        env.update(extra or {})
        result = subprocess.run(args, cwd=self.repo, env=env, text=True, capture_output=True, timeout=30)
        if ok:
            self.assertEqual(result.returncode, 0, f"{args}\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}")
        else:
            self.assertNotEqual(result.returncode, 0, f"expected failure: {args}\n{result.stdout}")
        return result

    def git(self, *args):
        return self.run_cmd(["git", *args]).stdout.strip()

    def release_step(self, name, workflow="tag-release.yml", **env):
        doc = WORKFLOWS[f".github/workflows/{workflow}"]
        steps = [s for job in doc["jobs"].values() for s in job.get("steps", []) if s.get("name") == name]
        self.assertEqual(len(steps), 1, name)
        script = steps[0]["run"]
        for key, value in env.items():
            script = script.replace(expr(key), value)
        self.assertNotIn("${{", script, "replace every workflow expression before executing a release step")
        shell_env = {k: v for k, v in env.items() if "." not in k}
        return self.run_cmd(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script], extra=shell_env
        )

    def snapshot(self):
        return {
            p.relative_to(self.repo).as_posix(): p.read_bytes()
            for p in self.repo.rglob("*")
            if p.is_file() and ".git" not in p.relative_to(self.repo).parts
        }

    def outputs(self):
        path = pathlib.Path(self.env["GITHUB_OUTPUT"])
        values = dict(line.split("=", 1) for line in path.read_text(encoding="utf-8").splitlines())
        path.unlink()
        return values

    def test_release_steps_are_ordered_serialized_and_guarded(self):
        doc = WORKFLOWS[".github/workflows/tag-release.yml"]
        self.assertEqual(doc["concurrency"], {"group": "tag-release", "cancel-in-progress": False})
        steps = doc["jobs"]["tag"]["steps"]
        names = [s.get("name") for s in steps]
        ordered = [
            "Read newest changelog version",
            "Extract release notes",
            "Pin own refs to the release",
            "Create annotated tag",
            "Publish GitHub Release",
            "Move floating major tag",
        ]
        positions = [names.index(name) for name in ordered]
        self.assertEqual(positions, sorted(positions))
        by_name = {s.get("name"): s for s in steps}
        for name in ordered[1:]:
            self.assertIn("steps.v.outputs.skip != 'true'", by_name[name]["if"])
        for name in ("Pin own refs to the release", "Create annotated tag"):
            self.assertIn("steps.v.outputs.tag_exists != 'true'", by_name[name]["if"])
        for name in ("Extract release notes", "Publish GitHub Release"):
            self.assertIn("steps.v.outputs.release_exists != 'true'", by_name[name]["if"])
        published = WORKFLOWS[".github/workflows/release.yml"]
        self.assertEqual(events(published)["release"]["types"], ["published"])
        self.assertEqual(published["jobs"]["move-major-tag"]["if"], expr("!github.event.release.prerelease"))

    def test_invalid_release_tags_leave_every_file_unchanged(self):
        before = self.snapshot()
        for args in ([], ["v1", "."], ["1.2.3", "."], ["v1.2.3-beta.1", "."], ["--check", "latest", "."]):
            with self.subTest(args=args):
                result = self.run_cmd(["bash", "scripts/pin-release-refs.sh", *args], ok=False)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(before, self.snapshot())

    def test_release_without_pin_token_only_reports_pinning(self):
        before = self.snapshot()
        result = self.release_step("Pin own refs to the release", TAG="v2.3.4", HAS_PIN_TOKEN="false")
        self.assertIn("::warning::RELEASE_PIN_TOKEN is not set", result.stdout)
        self.assertIn("dry run", result.stdout)
        self.assertEqual(before, self.snapshot())
        self.assertEqual(self.git("rev-parse", "HEAD"), self.initial)
        self.release_step("Create annotated tag", TAG="v2.3.4")
        self.assertEqual(self.git("cat-file", "-t", "refs/tags/v2.3.4"), "tag")
        remote = str(self.remote)
        self.assertEqual(self.git("--git-dir", remote, "rev-parse", "refs/tags/v2.3.4^{commit}"), self.initial)

    def test_release_with_pin_token_tags_a_detached_pinned_commit(self):
        self.release_step("Pin own refs to the release", TAG="v2.3.4", HAS_PIN_TOKEN="true")
        pinned = self.git("rev-parse", "HEAD")
        self.assertNotEqual(pinned, self.initial)
        self.assertEqual(self.git("rev-parse", "HEAD^"), self.initial)
        self.assertEqual(self.git("rev-parse", "main"), self.initial)
        self.assertEqual(self.git("status", "--porcelain"), "")
        own_refs = 0
        for file, doc in {**WORKFLOWS, **ACTIONS}.items():
            before = list(uses_of(doc))
            after = list(uses_of(load(file, self.repo)))
            expected = [
                ref[:-len("@main")] + "@v2.3.4" if ref.startswith(OWN + "/") and ref.endswith("@main") else ref
                for ref in before
            ]
            own_refs += sum(ref.startswith(OWN + "/") for ref in before)
            self.assertEqual(after, expected, file)
        self.assertGreater(own_refs, 0)
        self.release_step("Create annotated tag", TAG="v2.3.4")
        remote = str(self.remote)
        self.assertEqual(self.git("--git-dir", remote, "rev-parse", "v2.3.4^{commit}"), pinned)
        self.assertEqual(self.git("--git-dir", remote, "rev-parse", "main"), self.initial)
        summary = pathlib.Path(self.env["GITHUB_STEP_SUMMARY"]).read_text(encoding="utf-8")
        self.assertIn("Pinned refs for v2.3.4", summary)

    def test_release_pinning_is_a_noop_when_already_pinned(self):
        self.run_cmd(["bash", "scripts/pin-release-refs.sh", "v2.3.4"])
        self.git("commit", "-q", "-a", "-m", "already pinned")
        head = self.git("rev-parse", "HEAD")
        result = self.release_step("Pin own refs to the release", TAG="v2.3.4", HAS_PIN_TOKEN="true")
        self.assertIn("Nothing to pin", result.stdout)
        self.assertEqual(self.git("rev-parse", "HEAD"), head)

    def test_release_detection_skips_unreleased_and_reports_existing_state(self):
        self.release_step("Read newest changelog version")
        self.assertEqual(self.outputs(), {
            "version": "2.3.4", "tag": "v2.3.4", "skip": "false",
            "tag_exists": "false", "release_exists": "false",
        })
        self.git("tag", "v2.3.4")
        self.release_step("Read newest changelog version", FAKE_RELEASE_EXISTS="true")
        state = self.outputs()
        self.assertEqual((state["tag_exists"], state["release_exists"]), ("true", "true"))
        self.release_step("Read newest changelog version")
        state = self.outputs()
        self.assertEqual((state["tag_exists"], state["release_exists"]), ("true", "false"))
        (self.repo / "CHANGELOG.md").write_text("# Changelog\n\n## [Unreleased]\n", encoding="utf-8")
        self.release_step("Read newest changelog version")
        self.assertEqual(self.outputs(), {"skip": "true"})

    def test_release_notes_extract_only_the_selected_version(self):
        self.release_step(
            "Extract release notes",
            **{"steps.v.outputs.version": "2.3.4", "steps.v.outputs.tag": "v2.3.4"},
        )
        notes = (self.runner / "RELEASE_NOTES.md").read_text(encoding="utf-8")
        self.assertIn("Current fix", notes)
        self.assertNotIn("Previous fix", notes)
        summary = pathlib.Path(self.env["GITHUB_STEP_SUMMARY"]).read_text(encoding="utf-8")
        self.assertIn("Release notes for v2.3.4", summary)
        self.assertIn("Current fix", summary)
        for script, args in (
            ("changelog-latest-version.sh", ["missing.md"]),
            ("changelog-section.sh", ["2.3.4", "missing.md"]),
            ("changelog-section.sh", ["v2.3.4", "CHANGELOG.md"]),
        ):
            with self.subTest(script=script, args=args):
                self.run_cmd(["bash", "scripts/" + script, *args], ok=False)

    def test_both_release_workflows_move_only_the_matching_major_tag(self):
        remote = str(self.remote)
        self.git("tag", "-a", "v2.3.4", "-m", "v2.3.4")
        self.git("push", "-q", "origin", "refs/tags/v2.3.4")
        for workflow in ("tag-release.yml", "release.yml"):
            with self.subTest(workflow=workflow):
                self.release_step("Move floating major tag", workflow=workflow, TAG="v2.3.4")
                self.assertEqual(self.git("--git-dir", remote, "rev-parse", "refs/tags/v2^{commit}"), self.initial)
                before = self.git("ls-remote", "--tags", "origin")
                for tag in ("v2.4.0-rc.1", "latest", "2.4.0"):
                    result = self.release_step("Move floating major tag", workflow=workflow, TAG=tag)
                    self.assertIn("nothing to move", result.stdout)
                self.assertEqual(before, self.git("ls-remote", "--tags", "origin"))
        self.git("commit", "-q", "--allow-empty", "-m", "next")
        latest = self.git("rev-parse", "HEAD")
        self.git("tag", "v2.3.5")
        for workflow in ("tag-release.yml", "release.yml"):
            self.release_step("Move floating major tag", workflow=workflow, TAG="v2.3.5")
            self.assertEqual(self.git("--git-dir", remote, "rev-parse", "v2"), latest)
        self.assertEqual(self.git("--git-dir", remote, "rev-parse", "main"), self.initial)


if __name__ == "__main__":
    unittest.main(verbosity=2, argv=["workflow-action-schema-contracts"])
PY

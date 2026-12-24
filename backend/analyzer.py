"""
PRism Deterministic Python AST Static Analyzer.

Uses Python's built-in `ast` module for real syntax tree inspection.
Can be imported directly by FastAPI (`backend/main.py`) OR executed safely via
stdin/stdout JSON by the Node.js Express bridge (`server.ts`).
"""

from __future__ import annotations

import ast
import json
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Set

Severity = str  # "critical" | "high" | "medium" | "low"

SQL_KEYWORD_RE = re.compile(r"\b(SELECT|INSERT|UPDATE|DELETE|DROP|ALTER)\b", re.IGNORECASE)
SECRET_NAME_RE = re.compile(r"(SECRET|TOKEN|API_KEY|PASSWORD|PRIVATE_KEY|WEBHOOK_SECRET)", re.IGNORECASE)

DEFAULT_SEVERITIES: Dict[str, Severity] = {
    "SEC-PY-001": "critical",
    "SEC-PY-002": "critical",
    "SEC-PY-003": "high",
    "SEC-GEN-004": "high",
    "SEC-PY-006": "high",
    "REL-PY-010": "high",
    "REL-PY-011": "medium",
    "REL-PY-012": "medium",
    "PERF-SQL-020": "medium",
    "REL-SQL-014": "critical",
    "STYLE-GEN-030": "low",
    "STYLE-GEN-031": "low",
}

SEVERITY_PENALTY: Dict[Severity, int] = {
    "critical": 22,
    "high": 12,
    "medium": 6,
    "low": 2,
}


class AnalysisError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400, line: Optional[int] = None, column: Optional[int] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.line = line
        self.column = column


def _get_call_name(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        prefix = _get_call_name(node.value)
        return f"{prefix}.{node.attr}" if prefix else node.attr
    return ""


def _contains_sql_keywords(expr: ast.AST) -> bool:
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
        return bool(SQL_KEYWORD_RE.search(expr.value))
    if isinstance(expr, ast.JoinedStr):
        joined_text = "".join(
            part.value for part in expr.values if isinstance(part, ast.Constant) and isinstance(part.value, str)
        )
        return bool(SQL_KEYWORD_RE.search(joined_text))
    if isinstance(expr, ast.BinOp):
        return _contains_sql_keywords(expr.left) or _contains_sql_keywords(expr.right)
    if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute) and expr.func.attr == "format":
        return _contains_sql_keywords(expr.func.value)
    return False


def _is_dynamic_sql_expr(expr: ast.AST) -> bool:
    if not _contains_sql_keywords(expr):
        return False
    if isinstance(expr, ast.JoinedStr):
        return any(isinstance(v, ast.FormattedValue) for v in expr.values)
    if isinstance(expr, ast.BinOp) and isinstance(expr.op, (ast.Add, ast.Mod)):
        return not (isinstance(expr.left, ast.Constant) and isinstance(expr.right, ast.Constant))
    if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute) and expr.func.attr == "format":
        return True
    return False


class PythonAstVisitor(ast.NodeVisitor):
    def __init__(
        self,
        source_lines: List[str],
        enabled_rules: Optional[Set[str]],
        severity_overrides: Dict[str, Severity],
    ) -> None:
        self.source_lines = source_lines
        self.enabled_rules = enabled_rules
        self.severity_overrides = severity_overrides
        self.findings: List[Dict[str, Any]] = []
        self._counter = 1
        self._open_nodes_in_with: Set[int] = set()
        self._seen_keys: Set[tuple] = set()

    def _is_enabled(self, rule_id: str) -> bool:
        if self.enabled_rules is None:
            return True
        return rule_id in self.enabled_rules

    def _severity(self, rule_id: str) -> str:
        return self.severity_overrides.get(rule_id, DEFAULT_SEVERITIES.get(rule_id, "medium"))

    def _line_text(self, lineno: int) -> str:
        if 1 <= lineno <= len(self.source_lines):
            return self.source_lines[lineno - 1].strip()
        return ""

    def _add_finding(
        self,
        rule_id: str,
        title: str,
        category: str,
        node: ast.AST,
        description: str,
        recommendation: str,
        suggested_fix: Optional[str] = None,
    ) -> None:
        if not self._is_enabled(rule_id):
            return
        lineno = getattr(node, "lineno", 1)
        col = getattr(node, "col_offset", 0) + 1
        dedupe = (rule_id, lineno)
        if dedupe in self._seen_keys:
            return
        self._seen_keys.add(dedupe)

        self.findings.append(
            {
                "id": f"ast-{self._counter}",
                "ruleId": rule_id,
                "title": title,
                "severity": self._severity(rule_id),
                "category": category,
                "line": lineno,
                "column": col,
                "lineContent": self._line_text(lineno),
                "description": description,
                "recommendation": recommendation,
                "suggestedFix": suggested_fix,
            }
        )
        self._counter += 1

    def visit_With(self, node: ast.With) -> None:
        for item in node.items:
            if isinstance(item.context_expr, ast.Call) and _get_call_name(item.context_expr.func) == "open":
                self._open_nodes_in_with.add(id(item.context_expr))
        self.generic_visit(node)

    def visit_AsyncWith(self, node: ast.AsyncWith) -> None:
        for item in node.items:
            if isinstance(item.context_expr, ast.Call) and _get_call_name(item.context_expr.func) == "open":
                self._open_nodes_in_with.add(id(item.context_expr))
        self.generic_visit(node)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._check_mutable_defaults(node)
        self.generic_visit(node)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._check_mutable_defaults(node)
        self.generic_visit(node)

    def _check_mutable_defaults(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        defaults = list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]
        for default_node in defaults:
            if isinstance(default_node, (ast.List, ast.Dict, ast.Set)):
                self._add_finding(
                    rule_id="REL-PY-010",
                    title="Mutable Default Function Argument",
                    category="Reliability",
                    node=default_node,
                    description=(
                        f"Function '{node.name}' uses a mutable {type(default_node).__name__.lower()} literal "
                        "as a default parameter value. Python evaluates defaults once at definition time, sharing state across calls."
                    ),
                    recommendation="Default the parameter to None and allocate a fresh collection inside the function body.",
                    suggested_fix=f"def {node.name}(..., param=None): ...",
                )

    def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
        if node.type is None:
            self._add_finding(
                rule_id="REL-PY-011",
                title="Bare Except Clause Swallowing Signals",
                category="Reliability",
                node=node,
                description="Bare 'except:' catches BaseException including SystemExit and KeyboardInterrupt, masking root failures.",
                recommendation="Catch explicit exception classes such as 'except (ValueError, OSError) as exc:'.",
                suggested_fix="except (ValueError, OSError) as exc:",
            )
        self.generic_visit(node)

    def visit_Assign(self, node: ast.Assign) -> None:
        for target in node.targets:
            if isinstance(target, ast.Name):
                self._check_secret_assignment(target.id, node.value, node)
        if _is_dynamic_sql_expr(node.value):
            self._add_finding(
                rule_id="SEC-PY-001",
                title="Dynamic SQL String Construction",
                category="Security",
                node=node.value,
                description="Constructing SQL queries with f-strings, % formatting, .format(), or '+' exposes SQL injection if inputs are untrusted.",
                recommendation="Pass a static parameterized query string and bind variables separately in cursor.execute(sql, params).",
                suggested_fix='cursor.execute("SELECT ... WHERE user_id = ?", (user_id,))',
            )
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if isinstance(node.target, ast.Name) and node.value is not None:
            self._check_secret_assignment(node.target.id, node.value, node)
        self.generic_visit(node)

    def _check_secret_assignment(self, var_name: str, value_node: ast.AST, anchor: ast.AST) -> None:
        if (
            SECRET_NAME_RE.search(var_name)
            and isinstance(value_node, ast.Constant)
            and isinstance(value_node.value, str)
            and len(value_node.value.strip()) >= 8
        ):
            self._add_finding(
                rule_id="SEC-GEN-004",
                title="Hardcoded Secret or API Token Literal",
                category="Security",
                node=anchor,
                description=f"Variable '{var_name}' is assigned a static string literal that resembles an API key or secret.",
                recommendation="Load sensitive credentials from environment variables or a dedicated secret manager.",
                suggested_fix=f'{var_name} = os.environ["{var_name}"]',
            )

    def visit_Constant(self, node: ast.Constant) -> None:
        if isinstance(node.value, str) and re.search(r"\bSELECT\s+\*\s+FROM\b", node.value, re.IGNORECASE):
            self._add_finding(
                rule_id="PERF-SQL-020",
                title="Unbounded SELECT * Projection",
                category="Performance",
                node=node,
                description="Using SELECT * fetches all columns, increasing I/O and risking positional unpacking bugs after schema changes.",
                recommendation="Explicitly enumerate only the columns needed by this query.",
                suggested_fix="SELECT id, created_at FROM ...",
            )

    def visit_JoinedStr(self, node: ast.JoinedStr) -> None:
        raw_parts = "".join(p.value for p in node.values if isinstance(p, ast.Constant) and isinstance(p.value, str))
        if re.search(r"\bSELECT\s+\*\s+FROM\b", raw_parts, re.IGNORECASE):
            self._add_finding(
                rule_id="PERF-SQL-020",
                title="Unbounded SELECT * Projection",
                category="Performance",
                node=node,
                description="Using SELECT * fetches all columns, increasing I/O and risking positional unpacking bugs after schema changes.",
                recommendation="Explicitly enumerate only the columns needed by this query.",
                suggested_fix="SELECT id, created_at FROM ...",
            )
        self.generic_visit(node)

    def visit_Compare(self, node: ast.Compare) -> None:
        for op, comparator in zip(node.ops, node.comparators):
            if isinstance(op, (ast.Eq, ast.NotEq)) and isinstance(comparator, ast.Constant):
                if comparator.value is None or isinstance(comparator.value, bool):
                    op_fix = "is" if isinstance(op, ast.Eq) else "is not"
                    self._add_finding(
                        rule_id="STYLE-GEN-030",
                        title="Non-Idiomatic Identity Comparison",
                        category="Maintainability",
                        node=node,
                        description=f"Comparing to singleton '{comparator.value}' with '==' or '!=' invokes __eq__ rather than identity checks.",
                        recommendation=f"Use '{op_fix} {comparator.value}' for singleton comparisons in Python.",
                        suggested_fix=f"<expr> {op_fix} {comparator.value}",
                    )
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        call_name = _get_call_name(node.func)

        # 1. Dynamic code execution: eval / exec
        if call_name in {"eval", "exec"}:
            self._add_finding(
                rule_id="SEC-PY-002",
                title=f"Dynamic Code Execution ({call_name})",
                category="Security",
                node=node,
                description=f"Calling {call_name}() executes arbitrary Python code strings at runtime, creating severe RCE risk if input is tainted.",
                recommendation="Replace eval/exec with safe structured parsing such as json.loads() or ast.literal_eval() for literals.",
                suggested_fix="json.loads(...)",
            )

        # 2. SQL execute() with interpolated string
        if call_name.endswith(".execute") or call_name == "execute":
            if node.args and _is_dynamic_sql_expr(node.args[0]):
                self._add_finding(
                    rule_id="SEC-PY-001",
                    title="SQL String Interpolation in Query Execution",
                    category="Security",
                    node=node,
                    description="Passing a dynamically formatted SQL string to execute() allows SQL injection.",
                    recommendation="Use parameterized query placeholders (?, %s) with bound parameter tuples.",
                    suggested_fix='cursor.execute("SELECT ... WHERE user_id = ?", (user_id,))',
                )

        # 3. Subprocess shell=True or os.system/os.popen
        if call_name in {"os.system", "os.popen"}:
            self._add_finding(
                rule_id="SEC-PY-003",
                title="OS Shell Command Execution Risk",
                category="Security",
                node=node,
                description=f"{call_name}() spawns a system shell and is vulnerable to shell metacharacter injection.",
                recommendation="Use subprocess.run([...], shell=False, check=True) with an explicit argument list.",
                suggested_fix="subprocess.run([cmd, arg], shell=False, check=True)",
            )
        elif call_name.startswith("subprocess."):
            for kw in node.keywords:
                if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                    self._add_finding(
                        rule_id="SEC-PY-003",
                        title="Subprocess Shell Injection Risk (shell=True)",
                        category="Security",
                        node=node,
                        description="Invoking subprocess with shell=True passes the command through /bin/sh, enabling command injection.",
                        recommendation="Pass a list of arguments and set shell=False.",
                        suggested_fix='subprocess.check_output(["ping", "-c", "1", host], shell=False)',
                    )

        # 4. Insecure deserialization
        if call_name in {"pickle.loads", "pickle.load"}:
            self._add_finding(
                rule_id="SEC-PY-006",
                title="Unsafe Pickle Deserialization",
                category="Security",
                node=node,
                description="Python pickle can execute arbitrary code when deserializing untrusted payloads.",
                recommendation="Use JSON or a schema-validated format for untrusted data.",
                suggested_fix="json.loads(payload)",
            )
        elif call_name == "yaml.load":
            has_safe_loader = any(
                kw.arg == "Loader" and "SafeLoader" in _get_call_name(kw.value)
                for kw in node.keywords
            )
            if not has_safe_loader:
                self._add_finding(
                    rule_id="SEC-PY-006",
                    title="Unsafe PyYAML Loader",
                    category="Security",
                    node=node,
                    description="yaml.load() without SafeLoader can instantiate arbitrary Python objects.",
                    recommendation="Replace with yaml.safe_load(...).",
                    suggested_fix="yaml.safe_load(stream)",
                )

        # 5. open() without context manager
        if call_name == "open" and id(node) not in self._open_nodes_in_with:
            self._add_finding(
                rule_id="REL-PY-012",
                title="File Handle Opened Without Context Manager",
                category="Reliability",
                node=node,
                description="Calling open() outside a 'with' block can leak file descriptors if an exception interrupts execution.",
                recommendation="Wrap file access in 'with open(...) as f:'.",
                suggested_fix='with open(path, "r", encoding="utf-8") as f:',
            )

        # 6. Debug print() call
        if call_name == "print":
            self._add_finding(
                rule_id="STYLE-GEN-031",
                title="Unstructured print() Debug Statement",
                category="Maintainability",
                node=node,
                description="Direct print() calls bypass structured logging, log levels, and request correlation context.",
                recommendation="Use Python's logging module (logger.info / logger.debug).",
                suggested_fix="logger.info(...)",
            )

        self.generic_visit(node)


def analyze_python_source(
    code: str,
    language: str = "python",
    file_name: str = "untitled.py",
    enabled_rule_ids: Optional[List[str]] = None,
    rule_severities: Optional[Dict[str, str]] = None,
    engine_label: str = "Python 3.11 AST Engine",
    source_label: str = "Python AST Engine",
) -> Dict[str, Any]:
    started = time.perf_counter()

    if not isinstance(code, str) or not code.strip():
        raise AnalysisError(
            code="EMPTY_INPUT",
            message="Code editor is empty. Provide Python source code before analyzing.",
            status_code=400,
        )

    if len(code) > 200_000:
        raise AnalysisError(
            code="PAYLOAD_TOO_LARGE",
            message="Source buffer exceeds the 200 KB analysis limit.",
            status_code=413,
        )

    if language != "python":
        raise AnalysisError(
            code="UNSUPPORTED_LANGUAGE",
            message=(
                f"{engine_label} performs deterministic AST analysis on Python source code only. "
                f"Language '{language}' cannot be parsed by Python's ast module."
            ),
            status_code=422,
        )

    try:
        tree = ast.parse(code, filename=file_name or "<input>")
    except SyntaxError as exc:
        raise AnalysisError(
            code="SYNTAX_ERROR",
            message=f"Python SyntaxError on line {exc.lineno or 1}: {exc.msg}",
            status_code=422,
            line=exc.lineno or 1,
            column=exc.offset or 1,
        ) from exc

    source_lines = code.splitlines()
    enabled_set = set(enabled_rule_ids) if enabled_rule_ids is not None else None
    overrides = rule_severities or {}

    visitor = PythonAstVisitor(source_lines, enabled_set, overrides)
    visitor.visit(tree)

    severity_order = {"critical": 0, "high": 1, "medium": 2, "low": 3}
    findings = sorted(visitor.findings, key=lambda f: (severity_order.get(f["severity"], 9), f["line"]))

    penalty = sum(SEVERITY_PENALTY.get(f["severity"], 5) for f in findings)
    quality_score = max(0, 100 - penalty)

    has_critical = any(f["severity"] == "critical" for f in findings)
    has_high = any(f["severity"] == "high" for f in findings)
    if has_critical:
        status = "blocked"
    elif has_high or findings:
        status = "changes-requested"
    else:
        status = "passed"

    duration_ms = max(1, int((time.perf_counter() - started) * 1000))
    now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    return {
        "id": f"run-{uuid.uuid4().hex[:8]}",
        "title": f"AST Analysis — {file_name or 'untitled.py'}",
        "fileName": file_name or "untitled.py",
        "language": "python",
        "source": source_label,
        "engine": engine_label,
        "timestamp": now_utc,
        "linesAnalyzed": len(source_lines),
        "durationMs": duration_ms,
        "qualityScore": quality_score,
        "code": code,
        "findings": findings,
        "status": status,
    }


def _cli_main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as exc:
        sys.stdout.write(
            json.dumps(
                {
                    "ok": False,
                    "error": {
                        "code": "INVALID_JSON",
                        "message": f"Invalid JSON payload: {exc.msg}",
                        "statusCode": 400,
                    },
                }
            )
        )
        return 0

    try:
        language = payload.get("language", "python")

        if language == "sql":
            sys.modules.setdefault("backend.analyzer", sys.modules[__name__])

            from backend.sql_analyzer import analyze_sql_source

            result = analyze_sql_source(
                code=payload.get("code", ""),
                file_name=payload.get("file_name", "untitled.sql"),
                enabled_rule_ids=payload.get("enabled_rule_ids"),
                rule_severities=payload.get("rule_severities"),
            )
        else:
            result = analyze_python_source(
                code=payload.get("code", ""),
                language=language,
                file_name=payload.get("file_name", "untitled.py"),
                enabled_rule_ids=payload.get("enabled_rule_ids"),
                rule_severities=payload.get("rule_severities"),
                engine_label="Python 3.11 AST Engine",
                source_label="Python 3.11 AST Engine",
            )

        sys.stdout.write(json.dumps({"ok": True, "data": result}))

    except AnalysisError as exc:
        sys.stdout.write(
            json.dumps(
                {
                    "ok": False,
                    "error": {
                        "code": exc.code,
                        "message": exc.message,
                        "statusCode": exc.status_code,
                        "line": exc.line,
                        "column": exc.column,
                    },
                }
            )
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(_cli_main())

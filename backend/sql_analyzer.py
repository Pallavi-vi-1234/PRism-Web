
import time
import uuid
from datetime import datetime, timezone
from typing import Dict, List, Optional

import sqlglot
from sqlglot import exp

from analyzer import AnalysisError, SEVERITY_PENALTY


def analyze_sql_source(
    code: str,
    file_name: str = "untitled.sql",
    enabled_rule_ids: Optional[List[str]] = None,
    rule_severities: Optional[Dict[str, str]] = None,
) -> Dict:
    started = time.perf_counter()

    if not isinstance(code, str) or not code.strip():
        raise AnalysisError(
            code="EMPTY_INPUT",
            message="SQL editor is empty. Provide SQL source code before analyzing.",
            status_code=400,
        )

    if len(code) > 200_000:
        raise AnalysisError(
            code="PAYLOAD_TOO_LARGE",
            message="Source buffer exceeds the 200 KB analysis limit.",
            status_code=413,
        )

    try:
        statements = sqlglot.parse(code)
        tokens = sqlglot.Tokenizer().tokenize(code)
    except sqlglot.errors.ParseError as exc:
        raise AnalysisError(
            code="SYNTAX_ERROR",
            message=f"SQL syntax error: {str(exc)[:300]}",
            status_code=422,
        ) from exc

    enabled = set(enabled_rule_ids) if enabled_rule_ids is not None else None
    overrides = rule_severities or {}
    rule_id = "REL-SQL-014"

    findings: List[Dict] = []
    source_lines = code.splitlines()

    delete_positions = [
        (token.line, token.col)
        for token in tokens
        if token.token_type.name == "DELETE"
    ]
    delete_index = 0

    if enabled is None or rule_id in enabled:
        for statement in statements:
            if not isinstance(statement, exp.Delete):
                continue

            line, column = (
                delete_positions[delete_index]
                if delete_index < len(delete_positions)
                else (1, 1)
            )
            delete_index += 1

            if statement.args.get("where") is not None:
                continue

            severity = overrides.get(rule_id, "critical")

            line_content = (
                source_lines[line - 1].strip()
                if 1 <= line <= len(source_lines)
                else code.strip()
            )

            findings.append({
                "id": f"sql-{len(findings) + 1}",
                "ruleId": rule_id,
                "title": "Unguarded DELETE Without WHERE Clause",
                "severity": severity,
                "category": "Reliability",
                "line": line,
                "column": column,
                "lineContent": line_content,
                "description": (
                    "DELETE statement has no WHERE clause and may remove "
                    "every row from the target table."
                ),
                "recommendation": (
                    "Add a restrictive WHERE clause and verify the target "
                    "rows before executing the DELETE statement."
                ),
                "suggestedFix": "DELETE FROM users WHERE id = ?;",
            })

    penalty = sum(
        SEVERITY_PENALTY.get(item["severity"], 5)
        for item in findings
    )
    quality_score = max(0, 100 - penalty)

    has_critical = any(item["severity"] == "critical" for item in findings)
    has_high = any(item["severity"] == "high" for item in findings)

    if has_critical:
        status = "blocked"
    elif has_high or findings:
        status = "changes-requested"
    else:
        status = "passed"

    duration_ms = max(
        1,
        int((time.perf_counter() - started) * 1000),
    )

    return {
        "id": f"run-{uuid.uuid4().hex[:8]}",
        "title": f"SQL Analysis — {file_name}",
        "fileName": file_name,
        "language": "sql",
        "source": "SQLGlot Analyzer",
        "engine": "SQLGlot SQL Parser",
        "timestamp": datetime.now(timezone.utc).strftime(
            "%Y-%m-%d %H:%M UTC"
        ),
        "linesAnalyzed": len(source_lines),
        "durationMs": duration_ms,
        "qualityScore": quality_score,
        "code": code,
        "findings": findings,
        "status": status,
    }

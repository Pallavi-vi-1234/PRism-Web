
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

    DELETE_RULE_ID = "REL-SQL-014"
    SELECT_STAR_RULE_ID = "PERF-SQL-020"

    findings: List[Dict] = []
    source_lines = code.splitlines()

    # Find keyword positions in token order.
    token_index = 0

    def find_next_keyword(keyword: str):
        nonlocal token_index

        while token_index < len(tokens):
            token = tokens[token_index]
            token_index += 1

            if token.token_type.name == keyword:
                return token

        return None

    def get_line_content(line: int) -> str:
        if 1 <= line <= len(source_lines):
            return source_lines[line - 1].strip()
        return code.strip()

    def has_star_projection(select_statement: exp.Select) -> bool:
        for projection in select_statement.expressions:
            current = projection

            # Ignore wrappers such as aliases and parentheses.
            while isinstance(current, (exp.Alias, exp.Paren)):
                current = current.this

            # SELECT *
            if isinstance(current, exp.Star):
                return True

            # SELECT table.*
            if (
                isinstance(current, exp.Column)
                and isinstance(current.this, exp.Star)
            ):
                return True

        return False

    for statement in statements:

        # Rule 1: DELETE without WHERE
        if isinstance(statement, exp.Delete):
            delete_token = find_next_keyword("DELETE")

            if (
                (enabled is None or DELETE_RULE_ID in enabled)
                and statement.args.get("where") is None
            ):
                line = delete_token.line if delete_token else 1
                column = delete_token.col if delete_token else 1

                severity = overrides.get(
                    DELETE_RULE_ID,
                    "critical",
                )

                findings.append({
                    "id": f"sql-{len(findings) + 1}",
                    "ruleId": DELETE_RULE_ID,
                    "title": "Unguarded DELETE Without WHERE Clause",
                    "severity": severity,
                    "category": "Reliability",
                    "line": line,
                    "column": column,
                    "lineContent": get_line_content(line),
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

        # Rule 2: SELECT *
        elif isinstance(statement, exp.Select):
            select_token = find_next_keyword("SELECT")

            if (
                (enabled is None or SELECT_STAR_RULE_ID in enabled)
                and has_star_projection(statement)
            ):
                line = select_token.line if select_token else 1
                column = select_token.col if select_token else 1

                severity = overrides.get(
                    SELECT_STAR_RULE_ID,
                    "medium",
                )

                findings.append({
                    "id": f"sql-{len(findings) + 1}",
                    "ruleId": SELECT_STAR_RULE_ID,
                    "title": "Unbounded SELECT * Projection",
                    "severity": severity,
                    "category": "Performance",
                    "line": line,
                    "column": column,
                    "lineContent": get_line_content(line),
                    "description": (
                        "SELECT * retrieves every column and can increase "
                        "I/O and create unnecessary schema coupling."
                    ),
                    "recommendation": (
                        "Select only the columns required by the query."
                    ),
                    "suggestedFix": "SELECT id, name FROM users;",
                })

    penalty = sum(
        SEVERITY_PENALTY.get(item["severity"], 5)
        for item in findings
    )

    quality_score = max(0, 100 - penalty)

    has_critical = any(
        item["severity"] == "critical"
        for item in findings
    )

    has_high = any(
        item["severity"] == "high"
        for item in findings
    )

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

import sys

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from backend.analyzer import AnalysisError, analyze_python_source
from backend.sql_analyzer import analyze_sql_source
from backend.schemas import AnalyzeRequest, AnalyzeResponse, HealthResponse

app = FastAPI(
    title="PRism Code Review API",
    version="1.0.0",
    description="Deterministic Python AST and SQL analysis API for PRism.",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.get("/api/v1/health", response_model=HealthResponse)
def health() -> HealthResponse:
    return HealthResponse(
        status="ok",
        engine="FastAPI + Python AST + SQLGlot Engine",
        pythonVersion=sys.version.split()[0],
    )


@app.post("/api/v1/reviews/analyze", response_model=AnalyzeResponse)
def analyze_review(payload: AnalyzeRequest) -> AnalyzeResponse:
    try:
        if payload.language == "sql":
            result = analyze_sql_source(
                code=payload.code,
                file_name=payload.file_name,
                enabled_rule_ids=payload.enabled_rule_ids,
                rule_severities=payload.rule_severities,
            )
        else:
            result = analyze_python_source(
                code=payload.code,
                language=payload.language,
                file_name=payload.file_name,
                enabled_rule_ids=payload.enabled_rule_ids,
                rule_severities=payload.rule_severities,
                engine_label="FastAPI + Python AST Engine",
                source_label="FastAPI Backend",
            )

        return AnalyzeResponse(**result)

    except AnalysisError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={
                "code": exc.code,
                "message": exc.message,
                "line": exc.line,
                "column": exc.column,
            },
        ) from exc

/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 * @NModuleScope Public
 *
 * Modern SuiteQL Runner
 *
 * Standalone Suitelet for quickly running SuiteQL and viewing/downloading
 * results as a table, CSV, or JSON. The browser sends only the selected query
 * text when a selection exists in the editor.
 */

define(['N/log', 'N/query', 'N/runtime', 'N/ui/serverWidget', 'N/url'], function(
	log,
	query,
	runtime,
	serverWidget,
	url
) {
	var DEFAULT_ROW_LIMIT = 50;
	var MAX_LIMITED_ROWS = 5000;
	var MAX_ALL_ROWS = 50000;
	var PAGE_SIZE = 1000;
	var DEFAULT_ALLOWED_ROLE_IDS = ['3']; // Administrator. Override with custscript_suiteql_runner_allowed_roles.

	function onRequest(context) {
		if (context.request.method === 'POST') {
			handlePost(context);
			return;
		}

		assertAuthorizedUser();
		handleGet(context);
	}

	function handleGet(context) {
		var form = serverWidget.createForm({
			title: 'SuiteQL Runner',
			hideNavBar: false
		});

		var htmlField = form.addField({
			id: 'custpage_suiteql_runner_html',
			type: serverWidget.FieldType.INLINEHTML,
			label: 'SuiteQL Runner'
		});

		htmlField.defaultValue = pageHtml({
			endpointUrl: url.resolveScript({
				scriptId: runtime.getCurrentScript().id,
				deploymentId: runtime.getCurrentScript().deploymentId,
				returnExternalURL: false
			}),
			defaultRowLimit: DEFAULT_ROW_LIMIT,
			maxLimitedRows: MAX_LIMITED_ROWS,
			maxAllRows: MAX_ALL_ROWS,
			pageSize: PAGE_SIZE
		});

		context.response.writePage(form);
	}

	function handlePost(context) {
		var responsePayload;

		try {
			assertAuthorizedUser();
			var requestPayload = JSON.parse(context.request.body || '{}');

			if (requestPayload.action !== 'run') {
				throw userError('Unsupported action.');
			}

			responsePayload = runSuiteQL(requestPayload);
		} catch (error) {
			log.error({
				title: 'SuiteQL Runner Error',
				details: error
			});

			responsePayload = {
				ok: false,
				error: error.isUserFacing ? error.message : 'Query could not be completed. Check the Suitelet execution log for details.'
			};
		}

		context.response.setHeader({
			name: 'Content-Type',
			value: 'application/json; charset=UTF-8'
		});
		context.response.write(JSON.stringify(responsePayload));
	}

	function runSuiteQL(requestPayload) {
		var rawSql = String(requestPayload.sql || '');
		var sql = prepareSql(rawSql);
		var limitMode = requestPayload.limitMode === 'all' ? 'all' : 'limited';
		var rowLimit = parseInt(requestPayload.rowLimit, 10);
		var startedAt = new Date().getTime();
		var executedSql;
		var records;
		var columns;
		var truncated = false;

		validateSql(sql);

		if (limitMode === 'limited') {
			if (!rowLimit || rowLimit < 1) {
				rowLimit = DEFAULT_ROW_LIMIT;
			}
			rowLimit = Math.min(rowLimit, MAX_LIMITED_ROWS);
			executedSql = wrapLimitedSql(sql, rowLimit);
			var limitedResult = query.runSuiteQL({
				query: executedSql,
				params: []
			});
			records = limitedResult.asMappedResults();
			columns = limitedResult.columns;
		} else {
			executedSql = sql;
			var allResult = runAllRows(sql);
			records = allResult.records;
			columns = allResult.columns;
			truncated = allResult.truncated;
		}

		return {
			ok: true,
			records: records,
			columns: getColumns(records, columns),
			rowCount: records.length,
			limited: limitMode === 'limited',
			rowLimit: limitMode === 'limited' ? rowLimit : null,
			truncated: truncated,
			maxAllRows: limitMode === 'all' ? MAX_ALL_ROWS : null,
			elapsedMs: new Date().getTime() - startedAt,
			executedSql: executedSql
		};
	}

	function runAllRows(sql) {
		var records = [];
		var pagedData = query.runSuiteQLPaged({ query: sql, pageSize: PAGE_SIZE });
		var columns = [];
		var truncated = false;

		for (var i = 0; i < pagedData.pageRanges.length; i++) {
			if (records.length >= MAX_ALL_ROWS) {
				truncated = true;
				break;
			}

			var page = pagedData.fetch({ index: pagedData.pageRanges[i].index });
			var pageRecords = page.data.asMappedResults();
			if (!columns.length) { columns = page.data.columns || []; }
			var remaining = MAX_ALL_ROWS - records.length;
			if (pageRecords.length > remaining) {
				records = records.concat(pageRecords.slice(0, remaining));
				truncated = true;
				break;
			}
			records = records.concat(pageRecords);
		}

		return { records: records, columns: columns, truncated: truncated };
	}

	function prepareSql(sql) {
		var prepared = String(sql || '')
			.replace(/^\uFEFF/, '')
			.replace(/\u00a0/g, ' ')
			.replace(/^\s+|\s+$/g, '');
		var semicolons = findStatementSemicolons(prepared);

		if (semicolons.length > 1 || (semicolons.length && !onlyWhitespaceOrComments(prepared.substring(semicolons[0] + 1)))) {
			throw userError('Enter one SELECT or WITH statement only. A semicolon is allowed only at the end.');
		}
		if (semicolons.length) {
			prepared = prepared.substring(0, semicolons[0]) + prepared.substring(semicolons[0] + 1);
		}
		return prepared.replace(/^\s+|\s+$/g, '');
	}

	function validateSql(sql) {
		if (!sql) {
			throw userError('Enter a SuiteQL statement, or select one in the editor.');
		}

		if (!/^(select|with)\b/i.test(firstExecutableSql(sql))) {
			throw userError('Only SELECT and WITH queries are allowed.');
		}
	}

	function firstExecutableSql(sql) {
		return sql.substring(skipWhitespaceAndComments(sql, 0));
	}

	function wrapLimitedSql(sql, rowLimit) {
		return 'SELECT * FROM (\n' + sql + '\n) WHERE ROWNUM <= ' + rowLimit;
	}

	function getColumns(records, resultColumns) {
		var seen = {};
		var columns = [];
		(resultColumns || []).forEach(function(column) {
			var name = column.alias || column.fieldId || column.label || column.name;
			if (name && !seen[name]) { seen[name] = true; columns.push(name); }
		});

		records.forEach(function(record) {
			Object.keys(record).forEach(function(column) {
				if (!seen[column]) {
					seen[column] = true;
					columns.push(column);
				}
			});
		});

		return columns;
	}

	function userError(message) {
		var error = new Error(message);
		error.isUserFacing = true;
		return error;
	}

	function assertAuthorizedUser() {
		var configuredRoles = runtime.getCurrentScript().getParameter({ name: 'custscript_suiteql_runner_allowed_roles' });
		var allowedRoles = configuredRoles ? String(configuredRoles).split(',') : DEFAULT_ALLOWED_ROLE_IDS;
		var currentRole = String(runtime.getCurrentUser().role);
		var isAllowed = allowedRoles.some(function(role) { return String(role).replace(/^\s+|\s+$/g, '') === currentRole; });

		if (!isAllowed) {
			throw userError('You are not authorized to use this SuiteQL Runner.');
		}
	}

	function skipWhitespaceAndComments(sql, start) {
		var index = start || 0;

		while (index < sql.length) {
			while (index < sql.length && /\s/.test(sql.charAt(index))) { index++; }
			if (sql.substring(index, index + 2) === '--') {
				index += 2;
				while (index < sql.length && sql.charAt(index) !== '\n' && sql.charAt(index) !== '\r') { index++; }
				continue;
			}
			if (sql.substring(index, index + 2) === '/*') {
				var end = sql.indexOf('*/', index + 2);
				if (end === -1) { throw userError('Unterminated block comment.'); }
				index = end + 2;
				continue;
			}
			break;
		}

		return index;
	}

	function onlyWhitespaceOrComments(sql) {
		return skipWhitespaceAndComments(sql, 0) === sql.length;
	}

	function findStatementSemicolons(sql) {
		var semicolons = [];
		var inSingleQuote = false;
		var inDoubleQuote = false;

		for (var index = 0; index < sql.length; index++) {
			var character = sql.charAt(index);
			var next = sql.charAt(index + 1);

			if (inSingleQuote) {
				if (character === "'" && next === "'") { index++; }
				else if (character === "'") { inSingleQuote = false; }
				continue;
			}
			if (inDoubleQuote) {
				if (character === '"' && next === '"') { index++; }
				else if (character === '"') { inDoubleQuote = false; }
				continue;
			}
			if (character === "'") { inSingleQuote = true; continue; }
			if (character === '"') { inDoubleQuote = true; continue; }
			if (character === '-' && next === '-') {
				index += 2;
				while (index < sql.length && sql.charAt(index) !== '\n' && sql.charAt(index) !== '\r') { index++; }
				continue;
			}
			if (character === '/' && next === '*') {
				var commentEnd = sql.indexOf('*/', index + 2);
				if (commentEnd === -1) { throw userError('Unterminated block comment.'); }
				index = commentEnd + 1;
				continue;
			}
			if (character === ';') { semicolons.push(index); }
		}

		if (inSingleQuote || inDoubleQuote) { throw userError('Unterminated quoted string or identifier.'); }
		return semicolons;
	}

	function pageHtml(config) {
		return [
			'<style>',
			'	.sqr-app { color: #17202a; font-family: Arial, Helvetica, sans-serif; font-size: 13px; margin-top: 12px; max-width: 1480px; }',
			'	.sqr-shell { display: grid; gap: 14px; grid-template-columns: 1fr; }',
			'	.sqr-panel { background: #fff; border: 1px solid #c9d1dc; border-radius: 6px; min-width: 0; }',
			'	.sqr-panel-head { align-items: center; border-bottom: 1px solid #dfe5ec; display: flex; gap: 10px; justify-content: space-between; padding: 10px 12px; }',
			'	.sqr-title { color: #1f2a37; font-size: 14px; font-weight: 700; margin: 0; }',
			'	.sqr-subtitle { color: #5b6675; font-size: 12px; margin-left: 8px; }',
			'	.sqr-body { padding: 12px; }',
			'	.sqr-editor-wrap { border: 1px solid #aeb8c5; border-radius: 5px; display: grid; grid-template-columns: 48px minmax(0, 1fr); min-height: 420px; overflow: hidden; }',
			'	.sqr-line-numbers { background: #f3f6fa; border-right: 1px solid #d5dce5; box-sizing: border-box; color: #64748b; font-family: Consolas, Monaco, monospace; font-size: 13px; line-height: 1.45; overflow: hidden; padding: 10px 8px; text-align: right; user-select: none; white-space: pre; }',
			'	.sqr-editor { border: 0; box-sizing: border-box; color: #111827; font-family: Consolas, Monaco, monospace; font-size: 13px; line-height: 1.45; min-height: 420px; outline: none; padding: 10px; resize: vertical; tab-size: 2; width: 100%; }',
			'	.sqr-controls { align-items: end; background: #f8fafc; border: 1px solid #d5dce5; border-radius: 5px; display: grid; gap: 10px; grid-template-columns: 150px 120px minmax(220px, 1fr) auto; margin-top: 10px; padding: 10px; }',
			'	.sqr-field label, .sqr-format legend { color: #4b5563; display: block; font-size: 12px; font-weight: 700; margin: 0 0 4px; }',
			'	.sqr-field input, .sqr-field select { border: 1px solid #aeb8c5; border-radius: 4px; box-sizing: border-box; height: 32px; padding: 5px 8px; width: 100%; }',
			'	.sqr-format { border: 0; margin: 0; padding: 0; }',
			'	.sqr-format-options { align-items: center; display: flex; gap: 12px; height: 32px; }',
			'	.sqr-format label { align-items: center; display: inline-flex; gap: 5px; white-space: nowrap; }',
			'	.sqr-actions { align-items: end; display: flex; flex-wrap: wrap; gap: 8px; }',
			'	.sqr-button { background: #2563eb; border: 1px solid #1d4ed8; border-radius: 4px; color: #fff; cursor: pointer; font-size: 13px; font-weight: 700; height: 34px; padding: 0 13px; }',
			'	.sqr-button.secondary { background: #fff; border-color: #9ca3af; color: #1f2937; }',
			'	.sqr-button.mini { font-size: 12px; height: 26px; padding: 0 8px; }',
			'	.sqr-button:disabled { background: #9ca3af; border-color: #9ca3af; color: #fff; cursor: not-allowed; }',
			'	.sqr-schema { border: 1px solid #d5dce5; border-radius: 5px; margin-top: 12px; }',
			'	.sqr-schema-titlebar { align-items: center; background: #f8fafc; display: flex; justify-content: space-between; padding: 9px 10px; }',
			'	.sqr-schema-title { color: #334155; font-size: 13px; font-weight: 700; margin: 0; }',
			'	.sqr-schema-content.collapsed { display: none; }',
			'	.sqr-schema-head { align-items: end; background: #f8fafc; border-bottom: 1px solid #d5dce5; display: grid; gap: 10px; grid-template-columns: minmax(190px, 0.8fr) minmax(230px, 1.2fr) minmax(190px, 1fr) auto auto; padding: 10px; }',
			'	.sqr-tabs { align-items: center; border-bottom: 1px solid #d5dce5; display: flex; gap: 4px; padding: 8px 10px 0; }',
			'	.sqr-tab { background: #eef2f7; border: 1px solid #cbd5e1; border-bottom: 0; border-radius: 5px 5px 0 0; color: #334155; cursor: pointer; font-size: 12px; font-weight: 700; height: 30px; padding: 0 12px; }',
			'	.sqr-tab.active { background: #fff; color: #111827; }',
			'	.sqr-tab-panel { display: none; }',
			'	.sqr-tab-panel.active { display: block; }',
			'	.sqr-schema-status { color: #5b6675; font-size: 12px; min-height: 18px; padding: 8px 10px 0; }',
			'	.sqr-schema-fields { max-height: 260px; overflow: auto; padding: 10px; }',
			'	.sqr-joins { max-height: 260px; overflow: auto; padding: 10px; }',
			'	.sqr-joins-title { color: #334155; font-size: 12px; font-weight: 700; margin: 0 0 8px; }',
			'	.sqr-schema-table { border-collapse: collapse; min-width: 100%; width: max-content; }',
			'	.sqr-schema-table th, .sqr-schema-table td { border: 1px solid #d5dce5; padding: 5px 7px; text-align: left; vertical-align: middle; white-space: nowrap; }',
			'	.sqr-schema-table th { background: #eef2f7; color: #334155; font-weight: 700; position: sticky; top: 0; z-index: 1; }',
			'	.sqr-schema-empty { color: #6b7280; padding: 14px; }',
			'	.sqr-status { color: #4b5563; min-height: 18px; }',
			'	.sqr-error { background: #fff1f2; border: 1px solid #fecdd3; border-radius: 5px; color: #9f1239; padding: 10px; white-space: pre-wrap; }',
			'	.sqr-output { max-height: 760px; overflow: auto; width: 100%; }',
			'	.sqr-empty { border: 1px dashed #b9c2ce; border-radius: 5px; color: #6b7280; padding: 28px; text-align: center; }',
			'	.sqr-table { border-collapse: collapse; table-layout: auto; min-width: 100%; width: max-content; }',
			'	.sqr-table th, .sqr-table td { border: 1px solid #d5dce5; min-width: 140px; padding: 6px 8px; text-align: left; vertical-align: top; white-space: nowrap; word-break: normal; }',
			'	.sqr-table th { background: #eef2f7; color: #334155; font-weight: 700; position: sticky; top: 0; z-index: 1; }',
			'	.sqr-code { background: #0f172a; border-radius: 5px; color: #e5e7eb; font-family: Consolas, Monaco, monospace; font-size: 12px; line-height: 1.45; margin: 0; max-height: 640px; overflow: auto; padding: 12px; white-space: pre; }',
			'	.sqr-help { color: #6b7280; font-size: 12px; line-height: 1.4; margin-top: 8px; }',
			'	.sqr-history { background: #fff; border: 1px solid #d5dce5; border-radius: 5px; margin-top: 10px; }',
			'	.sqr-history.hidden { display: none; }',
			'	.sqr-history-head { align-items: center; background: #f8fafc; border-bottom: 1px solid #d5dce5; display: flex; justify-content: space-between; padding: 8px 10px; }',
			'	.sqr-history-title { color: #334155; font-size: 12px; font-weight: 700; margin: 0; }',
			'	.sqr-history-list { max-height: 180px; overflow: auto; }',
			'	.sqr-history-item { align-items: center; border-bottom: 1px solid #eef2f7; cursor: pointer; display: flex; gap: 8px; justify-content: space-between; padding: 7px 10px; }',
			'	.sqr-history-item:hover { background: #f3f6fa; }',
			'	.sqr-history-sql { color: #334155; flex: 1; font-family: Consolas, Monaco, monospace; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
			'	.sqr-history-time { color: #94a3b8; flex-shrink: 0; font-size: 11px; }',
			'	.sqr-history-empty { color: #6b7280; padding: 10px; }',
			'	.sqr-pagination { align-items: center; display: flex; gap: 10px; justify-content: flex-end; margin-top: 8px; }',
			'	.sqr-pagination span { color: #4b5563; font-size: 12px; }',
'	.sqr-footer { color: #6b7280; font-size: 12px; margin-top: 14px; text-align: center; }',
			'	@media (max-width: 1050px) { .sqr-controls, .sqr-schema-head { grid-template-columns: 1fr; } .sqr-actions { align-items: stretch; } .sqr-actions .sqr-button { width: 100%; } .sqr-editor-wrap, .sqr-editor { min-height: 320px; } }',
			'</style>',
			'<div class="sqr-app">',
			'	<div class="sqr-shell">',
			'		<section class="sqr-panel">',
			'			<div class="sqr-panel-head">',
			'				<h2 class="sqr-title">Query Editor<span class="sqr-subtitle">Selected text runs first</span></h2>',
			'				<div id="sqrSelection" class="sqr-status">No selection</div>',
			'			</div>',
			'			<div class="sqr-body">',
			'				<div class="sqr-editor-wrap">',
			'					<div id="sqrLineNumbers" class="sqr-line-numbers">1</div>',
			'					<textarea id="sqrSql" class="sqr-editor" spellcheck="false">--Transaction x Transactionline\nSELECT\n\tt.id,\n\tt.tranid,\n\tt.trandate,\n\tt.type,\n\ttl.item,\n\ttl.foreignamount\nFROM\n\ttransaction t\n\t\tjoin transactionline tl on (tl.transaction = t.id)\nWHERE\n\tROWNUM <= 20</textarea>',
			'				</div>',
			'				<div class="sqr-controls">',
			'					<div class="sqr-field">',
			'						<label for="sqrLimitMode">Rows</label>',
			'						<select id="sqrLimitMode">',
			'							<option value="limited">Limit rows</option>',
			'							<option value="all">Return up to ' + config.maxAllRows + ' rows</option>',
			'						</select>',
			'					</div>',
			'					<div class="sqr-field">',
			'						<label for="sqrRowLimit">Row limit</label>',
			'						<input id="sqrRowLimit" type="number" min="1" max="' + config.maxLimitedRows + '" value="' + config.defaultRowLimit + '">',
			'					</div>',
			'					<fieldset class="sqr-format">',
			'						<legend>Output</legend>',
			'						<div class="sqr-format-options">',
			'							<label><input type="radio" name="sqrFormat" value="table" checked>Table</label>',
			'							<label><input type="radio" name="sqrFormat" value="csv">CSV</label>',
			'							<label><input type="radio" name="sqrFormat" value="json">JSON</label>',
			'						</div>',
			'					</fieldset>',
			'					<div class="sqr-actions">',
			'						<button id="sqrRun" class="sqr-button" type="button">Run query</button>',
			'						<button id="sqrClearResults" class="sqr-button secondary" type="button" disabled>Clear results</button>',
			'						<button id="sqrDownloadCsv" class="sqr-button secondary" type="button" disabled>Download CSV</button>',
			'						<button id="sqrDownloadJson" class="sqr-button secondary" type="button" disabled>Download JSON</button>',
			'						<button id="sqrHistoryToggle" class="sqr-button secondary" type="button">History</button>',
			'						<button id="sqrResetSample" class="sqr-button secondary" type="button">Reset to sample</button>',
			'					</div>',
			'				</div>',
			'				<div id="sqrHistoryPanel" class="sqr-history hidden">',
			'					<div class="sqr-history-head">',
			'						<h3 class="sqr-history-title">Recent queries (saved in this browser)</h3>',
			'						<button id="sqrHistoryClear" class="sqr-button secondary mini" type="button">Clear history</button>',
			'					</div>',
			'					<div id="sqrHistoryList" class="sqr-history-list"><div class="sqr-history-empty">No queries run yet.</div></div>',
			'				</div>',
			'				<div class="sqr-schema">',
			'					<div class="sqr-schema-titlebar">',
			'						<h3 class="sqr-schema-title">Schema Helper</h3>',
			'						<button id="sqrToggleSchema" class="sqr-button secondary mini" type="button">Hide</button>',
			'					</div>',
			'					<div id="sqrSchemaContent" class="sqr-schema-content">',
			'					<div class="sqr-schema-head">',
			'						<div class="sqr-field">',
			'							<label for="sqrTableSearch">Search tables</label>',
			'							<input id="sqrTableSearch" type="search" placeholder="customer, transaction, item">',
			'						</div>',
			'						<div class="sqr-field">',
			'							<label for="sqrTableSelect">Table</label>',
			'							<select id="sqrTableSelect" disabled>',
			'								<option value="">Loading tables...</option>',
			'							</select>',
			'						</div>',
			'						<div class="sqr-field">',
			'							<label for="sqrFieldSearch">Search fields</label>',
			'							<input id="sqrFieldSearch" type="search" placeholder="id, entity, amount, date">',
			'						</div>',
			'						<button id="sqrInsertTable" class="sqr-button secondary" type="button" disabled>Insert table</button>',
			'						<button id="sqrClearSchema" class="sqr-button secondary" type="button" disabled>Clear table</button>',
			'					</div>',
			'					<div id="sqrSchemaStatus" class="sqr-schema-status">Loading Records Catalog...</div>',
			'					<div class="sqr-tabs">',
			'						<button id="sqrTablesTab" class="sqr-tab active" type="button" data-tab="tables">Tables and fields</button>',
			'						<button id="sqrJoinsTab" class="sqr-tab" type="button" data-tab="joins">Joins</button>',
			'					</div>',
			'					<div id="sqrTablesPanel" class="sqr-tab-panel active">',
			'						<div id="sqrSchemaFields" class="sqr-schema-fields"><div class="sqr-schema-empty">Select a table to view fields.</div></div>',
			'					</div>',
			'					<div id="sqrJoinsPanel" class="sqr-tab-panel">',
			'						<div id="sqrJoinSuggestions" class="sqr-joins"><div class="sqr-schema-empty">Select a table to view join suggestions.</div></div>',
			'					</div>',
			'					</div>',
			'				</div>',
			'				<div class="sqr-help">Tip: keep several statements in the editor and highlight only the one you want to execute. Without a selection, the full editor contents run. Press Ctrl/Cmd+Enter to run. Your draft and recent queries are saved in this browser.</div>',
			'			</div>',
			'		</section>',
			'		<section class="sqr-panel">',
			'			<div class="sqr-panel-head">',
			'				<h2 class="sqr-title">Results</h2>',
			'				<div id="sqrStatus" class="sqr-status">Ready</div>',
			'			</div>',
			'			<div class="sqr-body">',
			'				<div id="sqrOutput" class="sqr-output"><div class="sqr-empty">Run a query to see results.</div></div>',
			'			</div>',
			'		</section>',
			'	</div>',
			'	<div class="sqr-footer">Developed by Helton Silva @2026</div>',
			'</div>',
			'<script>',
			'(function() {',
			'	var endpointUrl = ' + JSON.stringify(config.endpointUrl) + ';',
			'	var lastResult = null;',
			'	var editor = document.getElementById("sqrSql");',
			'	var lineNumbers = document.getElementById("sqrLineNumbers");',
			'	var limitMode = document.getElementById("sqrLimitMode");',
			'	var rowLimit = document.getElementById("sqrRowLimit");',
			'	var runButton = document.getElementById("sqrRun");',
			'	var clearResultsButton = document.getElementById("sqrClearResults");',
			'	var downloadCsvButton = document.getElementById("sqrDownloadCsv");',
			'	var downloadJsonButton = document.getElementById("sqrDownloadJson");',
			'	var historyToggleButton = document.getElementById("sqrHistoryToggle");',
			'	var resetSampleButton = document.getElementById("sqrResetSample");',
			'	var historyPanel = document.getElementById("sqrHistoryPanel");',
			'	var historyClearButton = document.getElementById("sqrHistoryClear");',
			'	var historyList = document.getElementById("sqrHistoryList");',
			'	var output = document.getElementById("sqrOutput");',
			'	var status = document.getElementById("sqrStatus");',
			'	var selectionStatus = document.getElementById("sqrSelection");',
			'	var lastRenderedText = "";',
			'	var PAGE_SIZE_UI = 500;',
			'	var currentPage = 0;',
			'	var DRAFT_STORAGE_KEY = "sqrEditorDraft";',
			'	var DEFAULT_SAMPLE_SQL = "--Transaction x Transactionline\\nSELECT\\n\\tt.id,\\n\\tt.tranid,\\n\\tt.trandate,\\n\\tt.type,\\n\\ttl.item,\\n\\ttl.foreignamount\\nFROM\\n\\ttransaction t\\n\\t\\tjoin transactionline tl on (tl.transaction = t.id)\\nWHERE\\n\\tROWNUM <= 20";',
			'	var HISTORY_STORAGE_KEY = "sqrQueryHistory";',
			'	var MAX_HISTORY_ITEMS = 10;',
			'	var draftSaveTimer = null;',
			'	var tableSearch = document.getElementById("sqrTableSearch");',
			'	var tableSelect = document.getElementById("sqrTableSelect");',
			'	var fieldSearch = document.getElementById("sqrFieldSearch");',
			'	var toggleSchemaButton = document.getElementById("sqrToggleSchema");',
			'	var schemaContent = document.getElementById("sqrSchemaContent");',
			'	var insertTableButton = document.getElementById("sqrInsertTable");',
			'	var clearSchemaButton = document.getElementById("sqrClearSchema");',
			'	var schemaStatus = document.getElementById("sqrSchemaStatus");',
			'	var schemaFields = document.getElementById("sqrSchemaFields");',
			'	var joinSuggestions = document.getElementById("sqrJoinSuggestions");',
			'	var tablesTab = document.getElementById("sqrTablesTab");',
			'	var joinsTab = document.getElementById("sqrJoinsTab");',
			'	var tablesPanel = document.getElementById("sqrTablesPanel");',
			'	var joinsPanel = document.getElementById("sqrJoinsPanel");',
			'	var schemaTables = [];',
			'	var selectedSchemaTable = null;',
			'	var selectedSchemaDetail = null;',
			'	var activeSchemaTab = "tables";',
			'	var curatedSchemaTables = [',
			'		{ id: "transactionline", label: "Transaction Line" },',
			'		{ id: "transactionaccountingline", label: "Transaction Accounting Line" },',
			'		{ id: "inventoryassignment", label: "Inventory Assignment" },',
			'		{ id: "inventorynumber", label: "Inventory Number" },',
			'		{ id: "item", label: "Item" },',
			'		{ id: "entity", label: "Entity" },',
			'		{ id: "customer", label: "Customer" },',
			'		{ id: "vendor", label: "Vendor" },',
			'		{ id: "employee", label: "Employee" },',
			'		{ id: "account", label: "Account" },',
			'		{ id: "subsidiary", label: "Subsidiary" },',
			'		{ id: "department", label: "Department" },',
			'		{ id: "classification", label: "Class" },',
			'		{ id: "location", label: "Location" },',
			'		{ id: "accountingperiod", label: "Accounting Period" }',
			'	];',
			'	var fallbackSchemaDetails = {',
			'		transactionline: { label: "Transaction Line", fields: [',
			'			{ id: "id", label: "ID", dataType: "integer" }, { id: "transaction", label: "Transaction", dataType: "integer" }, { id: "line", label: "Line", dataType: "integer" }, { id: "linesequencenumber", label: "Line Sequence Number", dataType: "integer" }, { id: "mainline", label: "Main Line", dataType: "boolean" }, { id: "taxline", label: "Tax Line", dataType: "boolean" }, { id: "item", label: "Item", dataType: "integer" }, { id: "entity", label: "Entity", dataType: "integer" }, { id: "quantity", label: "Quantity", dataType: "float" }, { id: "rate", label: "Rate", dataType: "float" }, { id: "amount", label: "Amount", dataType: "currency" }, { id: "netamount", label: "Net Amount", dataType: "currency" }, { id: "foreignamount", label: "Foreign Amount", dataType: "currency" }, { id: "memo", label: "Memo", dataType: "text" }, { id: "expenseaccount", label: "Expense Account", dataType: "integer" }, { id: "department", label: "Department", dataType: "integer" }, { id: "class", label: "Class", dataType: "integer" }, { id: "location", label: "Location", dataType: "integer" }, { id: "subsidiary", label: "Subsidiary", dataType: "integer" }',
			'		] },',
			'		transactionaccountingline: { label: "Transaction Accounting Line", fields: [',
			'			{ id: "transaction", label: "Transaction", dataType: "integer" }, { id: "transactionline", label: "Transaction Line", dataType: "integer" }, { id: "account", label: "Account", dataType: "integer" }, { id: "debit", label: "Debit", dataType: "currency" }, { id: "credit", label: "Credit", dataType: "currency" }, { id: "amount", label: "Amount", dataType: "currency" }, { id: "posting", label: "Posting", dataType: "boolean" }, { id: "accountingbook", label: "Accounting Book", dataType: "integer" }',
			'		] }',
			'	};',
			'	var commonJoinTargets = {',
			'		account: "account", accountingbook: "accountingbook", accountingperiod: "accountingperiod", assemblyitem: "item", billaddress: "address", billingschedule: "billingschedule", class: "classification", contact: "contact", createdby: "employee", currency: "currency", customer: "customer", department: "department", employee: "employee", entity: "entity", expenseaccount: "account", item: "item", job: "job", lastmodifiedby: "employee", location: "location", memo: "", parent: "", partner: "partner", pricelevel: "pricelevel", project: "job", salesrep: "employee", shipaddress: "address", source: "", subsidiary: "subsidiary", supervisor: "employee", taxcode: "salestaxitem", terms: "term", transaction: "transaction", transactionline: "transactionline", units: "unitstype", vendor: "vendor"',
			'	};',
			
			'	function readStorage(key) {',
			'		try { return window.localStorage.getItem(key); } catch (error) { return null; }',
			'	}',
			'	function writeStorage(key, value) {',
			'		try { window.localStorage.setItem(key, value); } catch (error) { /* storage unavailable (private mode / quota) */ }',
			'	}',
			'	function removeStorage(key) {',
			'		try { window.localStorage.removeItem(key); } catch (error) { /* ignore */ }',
			'	}',
			'	function scheduleDraftSave() {',
			'		if (draftSaveTimer) { clearTimeout(draftSaveTimer); }',
			'		draftSaveTimer = setTimeout(function() { writeStorage(DRAFT_STORAGE_KEY, editor.value); }, 400);',
			'	}',
			'	function restoreDraft() {',
			'		var draft = readStorage(DRAFT_STORAGE_KEY);',
			'		if (draft) { editor.value = draft; }',
			'	}',
			'	function loadHistory() {',
			'		var raw = readStorage(HISTORY_STORAGE_KEY);',
			'		if (!raw) { return []; }',
			'		try {',
			'			var parsed = JSON.parse(raw);',
			'			return Array.isArray(parsed) ? parsed : [];',
			'		} catch (error) {',
			'			return [];',
			'		}',
			'	}',
			'	function addHistoryEntry(sql) {',
			'		var trimmed = String(sql || "").replace(/^\s+|\s+$/g, "");',
			'		if (!trimmed) { return; }',
			'		var history = loadHistory().filter(function(entry) { return entry.sql !== trimmed; });',
			'		history.unshift({ sql: trimmed, ranAt: Date.now() });',
			'		history = history.slice(0, MAX_HISTORY_ITEMS);',
			'		writeStorage(HISTORY_STORAGE_KEY, JSON.stringify(history));',
			'		renderHistory();',
			'	}',
			'	function formatHistoryTime(timestamp) {',
			'		var date = new Date(timestamp);',
			'		if (isNaN(date.getTime())) { return ""; }',
			'		return date.toLocaleString();',
			'	}',
			'	function renderHistory() {',
			'		var history = loadHistory();',
			'		if (!history.length) {',
			'			historyList.innerHTML = "<div class=\\"sqr-history-empty\\">No queries run yet.</div>";',
			'			return;',
			'		}',
			'		var html = "";',
			'		history.forEach(function(entry, index) {',
			'			var preview = entry.sql.replace(/\s+/g, " ");',
			'			if (preview.length > 160) { preview = preview.substring(0, 160) + "..."; }',
			'			html += "<div class=\\"sqr-history-item\\" data-history-index=\\"" + index + "\\">";',
			'			html += "<span class=\\"sqr-history-sql\\">" + escapeHtml(preview) + "</span>";',
			'			html += "<span class=\\"sqr-history-time\\">" + escapeHtml(formatHistoryTime(entry.ranAt)) + "</span>";',
			'			html += "</div>";',
			'		});',
			'		historyList.innerHTML = html;',
			'	}',
			'	function toggleHistoryPanel() {',
			'		var isHidden = historyPanel.className.indexOf("hidden") !== -1;',
			'		historyPanel.className = isHidden ? "sqr-history" : "sqr-history hidden";',
			'	}',
			'	function clearHistory() {',
			'		removeStorage(HISTORY_STORAGE_KEY);',
			'		renderHistory();',
			'	}',
			'	function selectedFormat() {',
			'		var checked = document.querySelector("input[name=sqrFormat]:checked");',
			'		return checked ? checked.value : "table";',
			'	}',
			'	function queryText() {',
			'		var start = editor.selectionStart || 0;',
			'		var end = editor.selectionEnd || 0;',
			'		if (end > start) {',
			'			return editor.value.substring(start, end);',
			'		}',
			'		return editor.value;',
			'	}',
			'	function updateSelectionStatus() {',
			'		var start = editor.selectionStart || 0;',
			'		var end = editor.selectionEnd || 0;',
			'		if (end > start) {',
			'			selectionStatus.textContent = String(end - start) + " selected characters";',
			'		} else {',
			'			selectionStatus.textContent = "No selection";',
			'		}',
			'	}',
			'	function updateLineNumbers() {',
			'		var lineCount = editor.value.split("\\n").length;',
			'		var numbers = [];',
			'		for (var i = 1; i <= lineCount; i++) {',
			'			numbers.push(i);',
			'		}',
			'		lineNumbers.textContent = numbers.join("\\n");',
			'		lineNumbers.style.height = editor.clientHeight + "px";',
			'		lineNumbers.scrollTop = editor.scrollTop;',
			'	}',
			'	function handleTabKey(event) {',
			'		var start = editor.selectionStart || 0;',
			'		var end = editor.selectionEnd || 0;',
			'		var value = editor.value;',
			'		var tabText = "\\t";',
			'		var lineStart;',
			'		var selectedText;',
			'		var replacement;',
			'		event.preventDefault();',
			'		if (!event.shiftKey) {',
			'			if (start === end) {',
			'				editor.value = value.substring(0, start) + tabText + value.substring(end);',
			'				editor.selectionStart = editor.selectionEnd = start + tabText.length;',
			'				updateLineNumbers();',
			'				scheduleDraftSave();',
			'				return;',
			'			}',
			'			lineStart = value.lastIndexOf("\\n", start - 1) + 1;',
			'			selectedText = value.substring(lineStart, end);',
			'			replacement = selectedText.replace(/^/gm, tabText);',
			'			editor.value = value.substring(0, lineStart) + replacement + value.substring(end);',
			'			editor.selectionStart = start + tabText.length;',
			'			editor.selectionEnd = lineStart + replacement.length;',
			'			updateLineNumbers();',
			'			scheduleDraftSave();',
			'			return;',
			'		}',
			'		lineStart = value.lastIndexOf("\\n", start - 1) + 1;',
			'		selectedText = value.substring(lineStart, end);',
			'		replacement = selectedText.replace(/^\\t/gm, "").replace(/^ {1,4}/gm, "");',
			'		editor.value = value.substring(0, lineStart) + replacement + value.substring(end);',
			'		editor.selectionStart = Math.max(lineStart, start - (selectedText.length - replacement.length));',
			'		editor.selectionEnd = lineStart + replacement.length;',
			'		updateLineNumbers();',
			'		scheduleDraftSave();',
			'	}',
			'	function setBusy(isBusy) {',
			'		runButton.disabled = isBusy;',
			'		runButton.textContent = isBusy ? "Running..." : "Run query";',
			'	}',
			'	function clearResults() {',
			'		lastResult = null;',
			'		lastRenderedText = "";',
			'		downloadCsvButton.disabled = true;',
			'		downloadJsonButton.disabled = true;',
			'		clearResultsButton.disabled = true;',
			'		status.textContent = "Ready";',
			'		output.innerHTML = "<div class=\\"sqr-empty\\">Run a query to see results.</div>";',
			'	}',
			'	function escapeHtml(value) {',
			'		if (value === null || value === undefined) { return ""; }',
			'		return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\\x27/g, "&#39;");',
			'	}',
			'	function recordsCatalogUrl(action, data) {',
			'		return "/app/recordscatalog/rcendpoint.nl?action=" + action + "&data=" + encodeURIComponent(JSON.stringify(data));',
			'	}',
			'	function requestRecordsCatalog(action, data) {',
			'		return new Promise(function(resolve, reject) {',
			'			var xhr = new XMLHttpRequest();',
			'			xhr.open("GET", recordsCatalogUrl(action, data), true);',
			'			xhr.onload = function() {',
			'				if (xhr.status !== 200) {',
			'					reject(new Error("Records Catalog returned HTTP " + xhr.status));',
			'					return;',
			'				}',
			'				try {',
			'					resolve(JSON.parse(xhr.response).data);',
			'				} catch (error) {',
			'					reject(error);',
			'				}',
			'			};',
			'			xhr.onerror = function() { reject(new Error("Unable to call the Records Catalog endpoint.")); };',
			'			xhr.send();',
			'		});',
			'	}',
			'	function insertIntoEditor(text) {',
			'		var start = editor.selectionStart || 0;',
			'		var end = editor.selectionEnd || 0;',
			'		var value = editor.value;',
			'		editor.value = value.substring(0, start) + text + value.substring(end);',
			'		editor.focus();',
			'		editor.selectionStart = editor.selectionEnd = start + text.length;',
			'		updateSelectionStatus();',
			'		updateLineNumbers();',
			'		scheduleDraftSave();',
			'	}',
			'	function fieldDescription(field) {',
			'		var candidates = [field.description, field.help, field.helpText, field.fieldHelp, field.tooltip, field.summary];',
			'		for (var i = 0; i < candidates.length; i++) {',
			'			if (candidates[i]) { return candidates[i]; }',
			'		}',
			'		return "";',
			'	}',
			'	function setSchemaTab(tabName) {',
			'		activeSchemaTab = tabName === "joins" ? "joins" : "tables";',
			'		tablesTab.className = activeSchemaTab === "tables" ? "sqr-tab active" : "sqr-tab";',
			'		joinsTab.className = activeSchemaTab === "joins" ? "sqr-tab active" : "sqr-tab";',
			'		tablesPanel.className = activeSchemaTab === "tables" ? "sqr-tab-panel active" : "sqr-tab-panel";',
			'		joinsPanel.className = activeSchemaTab === "joins" ? "sqr-tab-panel active" : "sqr-tab-panel";',
			'	}',
			'	function toggleSchemaHelper() {',
			'		var collapsed = schemaContent.className.indexOf("collapsed") === -1;',
			'		schemaContent.className = collapsed ? "sqr-schema-content collapsed" : "sqr-schema-content";',
			'		toggleSchemaButton.textContent = collapsed ? "Show" : "Hide";',
			'	}',
			'	function tableId(table) {',
			'		return table.id || table.scriptId || "";',
			'	}',
			'	function mergeSchemaTables(recordsCatalogTables) {',
			'		var byId = {};',
			'		(recordsCatalogTables || []).concat(curatedSchemaTables).forEach(function(table) {',
			'			var id = tableId(table).toLowerCase();',
			'			if (!id) { return; }',
			'			if (!byId[id]) {',
			'				byId[id] = table;',
			'			} else if (!byId[id].label && table.label) {',
			'				byId[id].label = table.label;',
			'			}',
			'		});',
			'		return Object.keys(byId).map(function(id) { return byId[id]; }).sort(function(a, b) {',
			'			return String(a.label || tableId(a)).localeCompare(String(b.label || tableId(b)));',
			'		});',
			'	}',
			'	function normalizeJoinTarget(value) {',
			'		if (!value) { return ""; }',
			'		if (typeof value === "string") { return value; }',
			'		if (typeof value === "object") { return value.id || value.scriptId || value.name || value.recordType || value.type || ""; }',
			'		return "";',
			'	}',
			'	function metadataJoinTargets(field) {',
			'		var targets = [];',
			'		var keys = ["referenceType", "referenceTypes", "referencedRecordType", "referencedRecordTypes", "selectRecordType", "selectRecordTypes", "sourceRecordType", "sourceRecordTypes", "targetRecordType", "targetRecordTypes", "recordType", "recordTypes"];',
			'		keys.forEach(function(key) {',
			'			var value = field[key];',
			'			if (Array.isArray(value)) {',
			'				value.forEach(function(item) { targets.push(normalizeJoinTarget(item)); });',
			'			} else {',
			'				targets.push(normalizeJoinTarget(value));',
			'			}',
			'		});',
			'		return targets.filter(function(target, index) {',
			'			return target && targets.indexOf(target) === index;',
			'		});',
			'	}',
			'	function guessedJoinTarget(fieldId) {',
			'		var id = String(fieldId || "").toLowerCase();',
			'		if (commonJoinTargets.hasOwnProperty(id)) { return commonJoinTargets[id]; }',
			'		if (/account$/.test(id)) { return "account"; }',
			'		if (/employee$/.test(id) || /user$/.test(id) || /by$/.test(id)) { return "employee"; }',
			'		if (/customer$/.test(id)) { return "customer"; }',
			'		if (/vendor$/.test(id)) { return "vendor"; }',
			'		if (/item$/.test(id)) { return "item"; }',
			'		if (/transaction$/.test(id) || /tran$/.test(id)) { return "transaction"; }',
			'		return "";',
			'	}',
			'	function aliasForTable(tableId) {',
			'		var cleaned = String(tableId || "joined_table").replace(/[^a-z0-9_]/gi, "_").toLowerCase();',
			'		if (cleaned.length > 22) { cleaned = cleaned.substring(0, 22); }',
			'		return cleaned + "_j";',
			'	}',
			'	function joinSql(sourceTable, sourceField, targetTable) {',
			'		var alias = aliasForTable(targetTable);',
			'		return "\\nLEFT JOIN " + targetTable + " " + alias + "\\n\\tON " + alias + ".id = " + sourceTable + "." + sourceField;',
			'	}',
			'	function relationshipJoinSql(targetTable, targetAlias, leftExpression, rightExpression) {',
			'		return "\\nLEFT JOIN " + targetTable + " " + targetAlias + "\\n\\tON " + leftExpression + " = " + rightExpression;',
			'	}',
			'	function buildJoinSuggestions() {',
			'		var fields = selectedSchemaDetail && selectedSchemaDetail.fields ? selectedSchemaDetail.fields : [];',
			'		var suggestions = [];',
			'		var seen = {};',
			'		function addSuggestion(fieldId, targetTable, sql, source) {',
			'			var key = fieldId + "|" + targetTable + "|" + sql;',
			'			if (seen[key]) { return; }',
			'			seen[key] = true;',
			'			suggestions.push({ fieldId: fieldId, targetTable: targetTable, sql: sql, source: source });',
			'		}',
			'		fields.forEach(function(field) {',
			'			var fieldId = field.id || "";',
			'			if (!fieldId || fieldId === "id") { return; }',
			'			var targets = metadataJoinTargets(field);',
			'			var guessedTarget = guessedJoinTarget(fieldId);',
			'			if (guessedTarget) { targets.push(guessedTarget); }',
			'			targets.forEach(function(target) {',
			'				target = String(target || "").toLowerCase();',
			'				if (!target || target === selectedSchemaTable || target === "string" || target === "integer" || target === "float" || target === "boolean" || target === "date") { return; }',
			'				addSuggestion(fieldId, target, joinSql(selectedSchemaTable, fieldId, target), metadataJoinTargets(field).length ? "metadata" : "guess");',
			'			});',
			'		});',
			'		if (selectedSchemaTable === "transaction") {',
			'			addSuggestion("id", "transactionline", relationshipJoinSql("transactionline", "tl", "tl.transaction", "transaction.id"), "common");',
			'			addSuggestion("id", "transactionaccountingline", relationshipJoinSql("transactionaccountingline", "tal", "tal.transaction", "transaction.id"), "common");',
			'		}',
			'		if (selectedSchemaTable === "transactionline") {',
			'			addSuggestion("transaction", "transaction", relationshipJoinSql("transaction", "t", "t.id", "transactionline.transaction"), "common");',
			'			addSuggestion("id", "transactionaccountingline", relationshipJoinSql("transactionaccountingline", "tal", "tal.transaction = transactionline.transaction\\n\\tAND tal.transactionline", "transactionline.id"), "common");',
			'			addSuggestion("item", "item", joinSql("transactionline", "item", "item"), "common");',
			'		}',
			'		if (selectedSchemaTable === "transactionaccountingline") {',
			'			addSuggestion("transaction", "transaction", relationshipJoinSql("transaction", "t", "t.id", "transactionaccountingline.transaction"), "common");',
			'			addSuggestion("transactionline", "transactionline", relationshipJoinSql("transactionline", "tl", "tl.id", "transactionaccountingline.transactionline"), "common");',
			'			addSuggestion("account", "account", joinSql("transactionaccountingline", "account", "account"), "common");',
			'		}',
			'		return suggestions.slice(0, 50);',
			'	}',
			'	function renderJoinSuggestions() {',
			'		if (!selectedSchemaDetail) {',
			'			joinSuggestions.innerHTML = "<div class=\\"sqr-schema-empty\\">Select a table to view join suggestions.</div>";',
			'			return;',
			'		}',
			'		var suggestions = buildJoinSuggestions();',
			'		if (!suggestions.length) {',
			'			joinSuggestions.innerHTML = "<div class=\\"sqr-joins-title\\">Join Suggestions</div><div class=\\"sqr-schema-empty\\">No obvious joins found for this table.</div>";',
			'			return;',
			'		}',
			'		var html = "<div class=\\"sqr-joins-title\\">Join Suggestions</div>";',
			'		html += "<table class=\\"sqr-schema-table\\"><thead><tr><th>Source field</th><th>Target table</th><th>Basis</th><th>Insert</th></tr></thead><tbody>";',
			'		suggestions.forEach(function(suggestion) {',
			'			html += "<tr>";',
			'			html += "<td><code>" + escapeHtml(selectedSchemaTable + "." + suggestion.fieldId) + "</code></td>";',
			'			html += "<td><code>" + escapeHtml(suggestion.targetTable) + "</code></td>";',
			'			html += "<td>" + escapeHtml(suggestion.source) + "</td>";',
			'			html += "<td><button class=\\"sqr-button secondary mini sqr-join-insert\\" type=\\"button\\" data-insert=\\"" + encodeURIComponent(suggestion.sql) + "\\">LEFT JOIN</button></td>";',
			'			html += "</tr>";',
			'		});',
			'		html += "</tbody></table>";',
			'		joinSuggestions.innerHTML = html;',
			'	}',
			'	function renderTableOptions() {',
			'		var searchText = tableSearch.value.trim().toLowerCase();',
			'		var filtered = schemaTables.filter(function(table) {',
			'			if (!searchText) { return true; }',
			'			return [tableId(table), table.label, table.scriptId].join(" ").toLowerCase().indexOf(searchText) !== -1;',
			'		}).slice(0, 200);',
			'		var options = ["<option value=\\"\\">Select a table...</option>"];',
			'		filtered.forEach(function(table) {',
			'			var id = tableId(table);',
			'			var label = (table.label || id) + " (" + id + ")";',
			'			options.push("<option value=\\"" + escapeHtml(id) + "\\">" + escapeHtml(label) + "</option>");',
			'		});',
			'		tableSelect.innerHTML = options.join("");',
			'		if (selectedSchemaTable) { tableSelect.value = selectedSchemaTable; }',
			'		tableSelect.disabled = !schemaTables.length;',
			'		schemaStatus.textContent = schemaTables.length ? "Showing " + filtered.length + " of " + schemaTables.length + " tables." : "No tables loaded.";',
			'	}',
			'	function populateSchemaTables() {',
			'		schemaStatus.textContent = "Loading Records Catalog tables...";',
			'		requestRecordsCatalog("getRecordTypes", { structureType: "FLAT" })',
			'			.then(function(data) {',
			'				schemaTables = mergeSchemaTables(data);',
			'				renderTableOptions();',
			'			})',
			'			.catch(function(error) {',
			'				schemaTables = mergeSchemaTables([]);',
			'				renderTableOptions();',
			'				schemaStatus.textContent = error.message + " Showing built-in important SuiteQL tables only.";',
			'			});',
			'	}',
			'	function buildSchemaRows() {',
			'		var fields = selectedSchemaDetail && selectedSchemaDetail.fields ? selectedSchemaDetail.fields : [];',
			'		var searchText = fieldSearch.value.trim().toLowerCase();',
			'		return fields.filter(function(field) {',
			'			if (!searchText) { return true; }',
			'			return [field.id, field.label, field.dataType, fieldDescription(field)].join(" ").toLowerCase().indexOf(searchText) !== -1;',
			'		});',
			'	}',
			'	function renderSchemaFields() {',
			'		if (!selectedSchemaDetail) {',
			'			schemaFields.innerHTML = "<div class=\\"sqr-schema-empty\\">Select a table to view fields.</div>";',
			'			schemaFields.style.display = "none";',
			'			renderJoinSuggestions();',
			'			insertTableButton.disabled = true;',
			'			clearSchemaButton.disabled = true;',
			'			return;',
			'		}',
			'		var rows = buildSchemaRows();',
			'		schemaFields.style.display = "block";',
			'		insertTableButton.disabled = false;',
			'		clearSchemaButton.disabled = false;',
			'		schemaStatus.textContent = (selectedSchemaDetail.label || selectedSchemaTable) + " (" + selectedSchemaTable + "): " + rows.length + " fields displayed.";',
			'		if (!rows.length) {',
			'			schemaFields.innerHTML = "<div class=\\"sqr-schema-empty\\">No fields match the current search.</div>";',
			'			renderJoinSuggestions();',
			'			return;',
			'		}',
			'		var html = "<table class=\\"sqr-schema-table\\"><thead><tr><th>Field</th><th>ID</th><th>Type</th><th>Insert</th><th>Description</th></tr></thead><tbody>";',
			'		rows.forEach(function(field) {',
			'			var fieldId = field.id || "";',
			'			var qualified = selectedSchemaTable + "." + fieldId;',
			'			html += "<tr>";',
			'			html += "<td>" + escapeHtml(field.label || "") + "</td>";',
			'			html += "<td><code>" + escapeHtml(fieldId) + "</code></td>";',
			'			html += "<td>" + escapeHtml(field.dataType || "") + "</td>";',
			'			html += "<td><button class=\\"sqr-button secondary mini sqr-insert\\" type=\\"button\\" data-insert=\\"" + escapeHtml(fieldId) + "\\">field</button> ";',
			'			html += "<button class=\\"sqr-button secondary mini sqr-insert\\" type=\\"button\\" data-insert=\\"" + escapeHtml(qualified) + "\\">table.field</button></td>";',
			'			html += "<td>" + escapeHtml(fieldDescription(field)) + "</td>";',
			'			html += "</tr>";',
			'		});',
			'		html += "</tbody></table>";',
			'		schemaFields.innerHTML = html;',
			'		renderJoinSuggestions();',
			'	}',
			'	function loadSchemaTable(tableId) {',
			'		selectedSchemaTable = tableId;',
			'		selectedSchemaDetail = null;',
			'		renderSchemaFields();',
			'		if (!tableId) {',
			'			schemaStatus.textContent = "Select a table to view fields.";',
			'			return;',
			'		}',
			'		schemaStatus.textContent = "Loading fields for " + tableId + "...";',
			'		requestRecordsCatalog("getRecordTypeDetail", { scriptId: tableId, detailType: "SS_ANAL" })',
			'			.then(function(data) {',
			'				selectedSchemaDetail = data;',
			'				renderSchemaFields();',
			'			})',
			'			.catch(function(error) {',
			'				if (fallbackSchemaDetails[tableId]) {',
			'					selectedSchemaDetail = fallbackSchemaDetails[tableId];',
			'					renderSchemaFields();',
			'					schemaStatus.textContent = "Using built-in metadata for " + tableId + " because Records Catalog did not return field details.";',
			'					return;',
			'				}',
			'				schemaStatus.textContent = error.message;',
			'				schemaFields.innerHTML = "<div class=\\"sqr-schema-empty\\">Unable to load field metadata for " + escapeHtml(tableId) + ".</div>";',
			'			});',
			'	}',
			'	function clearSchemaSelection() {',
			'		selectedSchemaTable = null;',
			'		selectedSchemaDetail = null;',
			'		tableSelect.value = "";',
			'		fieldSearch.value = "";',
			'		renderSchemaFields();',
			'		schemaStatus.textContent = "Table selection cleared.";',
			'	}',
			'	function csvValue(value) {',
			'		if (value === null || value === undefined) { return ""; }',
			'		var text = String(value);',
			'		if (/^[=+\\-@]/.test(text)) { text = "\\x27" + text; }',
			'		if (/[",\\r\\n]/.test(text)) {',
			'			return "\\"" + text.replace(/"/g, "\\"\\"") + "\\"";',
			'		}',
			'		return text;',
			'	}',
			'	function toCsv(result) {',
			'		var columns = result.columns || [];',
			'		var lines = [columns.map(csvValue).join(",")];',
			'		(result.records || []).forEach(function(row) {',
			'			lines.push(columns.map(function(column) { return csvValue(row[column]); }).join(","));',
			'		});',
			'		return lines.join("\\r\\n");',
			'	}',
			'	function render() {',
			'		if (!lastResult) { return; }',
			'		var format = selectedFormat();',
			'		if (format === "json") {',
			'			lastRenderedText = JSON.stringify(lastResult.records || [], null, 2);',
			'			output.innerHTML = "<pre class=\\"sqr-code\\"></pre><div class=\\"sqr-help\\"><a href=\\"#\\" id=\\"sqrCopyOutput\\">Copy JSON</a></div>";',
			'			output.querySelector("pre").textContent = lastRenderedText;',
			'			return;',
			'		}',
			'		if (format === "csv") {',
			'			lastRenderedText = toCsv(lastResult);',
			'			output.innerHTML = "<pre class=\\"sqr-code\\"></pre><div class=\\"sqr-help\\"><a href=\\"#\\" id=\\"sqrCopyOutput\\">Copy CSV</a></div>";',
			'			output.querySelector("pre").textContent = lastRenderedText;',
			'			return;',
			'		}',
			'		lastRenderedText = "";',
			'		renderTable(lastResult);',
			'	}',
			'	function copyRenderedOutput() {',
			'		if (!lastRenderedText) { return; }',
			'		function copied() { status.textContent = "Copied output to clipboard."; }',
			'		if (navigator.clipboard && navigator.clipboard.writeText) {',
			'			navigator.clipboard.writeText(lastRenderedText).then(copied).catch(function() { fallbackCopyRenderedOutput(copied); });',
			'			return;',
			'		}',
			'		fallbackCopyRenderedOutput(copied);',
			'	}',
			'	function fallbackCopyRenderedOutput(callback) {',
			'		var textarea = document.createElement("textarea");',
			'		textarea.value = lastRenderedText;',
			'		textarea.style.position = "fixed";',
			'		textarea.style.left = "-9999px";',
			'		document.body.appendChild(textarea);',
			'		textarea.focus();',
			'		textarea.select();',
			'		document.execCommand("copy");',
			'		document.body.removeChild(textarea);',
			'		callback();',
			'	}',
			'	function renderTable(result) {',
			'		var columns = result.columns || [];',
			'		var records = result.records || [];',
			'		if (!records.length) {',
			'			output.innerHTML = "<div class=\\"sqr-empty\\">Query completed. No rows returned.</div>";',
			'			return;',
			'		}',
			'		var totalPages = Math.max(1, Math.ceil(records.length / PAGE_SIZE_UI));',
			'		if (currentPage >= totalPages) { currentPage = totalPages - 1; }',
			'		if (currentPage < 0) { currentPage = 0; }',
			'		var paged = records.length > PAGE_SIZE_UI;',
			'		var pageRecords = paged ? records.slice(currentPage * PAGE_SIZE_UI, (currentPage + 1) * PAGE_SIZE_UI) : records;',
			'		var html = "<table class=\\"sqr-table\\"><thead><tr>";',
			'		columns.forEach(function(column) { html += "<th>" + escapeHtml(column) + "</th>"; });',
			'		html += "</tr></thead><tbody>";',
			'		pageRecords.forEach(function(row) {',
			'			html += "<tr>";',
			'			columns.forEach(function(column) { html += "<td>" + escapeHtml(row[column]) + "</td>"; });',
			'			html += "</tr>";',
			'		});',
			'		html += "</tbody></table>";',
			'		if (paged) {',
			'			html += "<div class=\\"sqr-pagination\\">";',
			'			html += "<button id=\\"sqrPagePrev\\" class=\\"sqr-button secondary mini\\" type=\\"button\\"" + (currentPage === 0 ? " disabled" : "") + ">Prev</button>";',
			'			html += "<span>Page " + (currentPage + 1) + " of " + totalPages + " (" + records.length + " rows, " + PAGE_SIZE_UI + "/page)</span>";',
			'			html += "<button id=\\"sqrPageNext\\" class=\\"sqr-button secondary mini\\" type=\\"button\\"" + (currentPage >= totalPages - 1 ? " disabled" : "") + ">Next</button>";',
			'			html += "</div>";',
			'		}',
			'		output.innerHTML = html;',
			'	}',
			'	function goToPage(delta) {',
			'		currentPage += delta;',
			'		if (lastResult) { renderTable(lastResult); }',
			'	}',
			'	function download(filename, content, contentType) {',
			'		var blob = new Blob([content], { type: contentType });',
			'		var link = document.createElement("a");',
			'		link.href = URL.createObjectURL(blob);',
			'		link.download = filename;',
			'		document.body.appendChild(link);',
			'		link.click();',
			'		setTimeout(function() { URL.revokeObjectURL(link.href); link.remove(); }, 0);',
			'	}',
			'	function runQuery() {',
			'		var payload = {',
			'			action: "run",',
			'			sql: queryText(),',
			'			limitMode: limitMode.value,',
			'			rowLimit: rowLimit.value',
			'		};',
			'		setBusy(true);',
			'		status.textContent = "Running SuiteQL...";',
			'		output.innerHTML = "<div class=\\"sqr-empty\\">Running query...</div>";',
			'		fetch(endpointUrl, {',
			'			method: "POST",',
			'			headers: { "Content-Type": "application/json" },',
			'			credentials: "same-origin",',
			'			body: JSON.stringify(payload)',
			'		}).then(function(response) {',
			'			if (!response.ok) { throw new Error("HTTP " + response.status); }',
			'			return response.json();',
			'		}).then(function(result) {',
			'			if (!result.ok) { throw new Error(result.error || "SuiteQL failed."); }',
			'			lastResult = result;',
			'			currentPage = 0;',
			'			addHistoryEntry(payload.sql);',
			'			clearResultsButton.disabled = false;',
			'			downloadCsvButton.disabled = false;',
			'			downloadJsonButton.disabled = false;',
			'			status.textContent = result.rowCount + " rows in " + result.elapsedMs + " ms" + (result.limited ? " (limited to " + result.rowLimit + ")" : result.truncated ? " (stopped at " + result.maxAllRows + " rows)" : "");',
			'			render();',
			'		}).catch(function(error) {',
			'			lastResult = null;',
			'			clearResultsButton.disabled = false;',
			'			downloadCsvButton.disabled = true;',
			'			downloadJsonButton.disabled = true;',
			'			status.textContent = "Error";',
			'			output.innerHTML = "<div class=\\"sqr-error\\"></div>";',
			'			output.querySelector("div").textContent = error.message || String(error);',
			'		}).then(function() {',
			'			setBusy(false);',
			'		});',
			'	}',
			'	editor.addEventListener("select", updateSelectionStatus);',
			'	editor.addEventListener("keyup", updateSelectionStatus);',
			'	editor.addEventListener("mouseup", updateSelectionStatus);',
			'	editor.addEventListener("input", updateLineNumbers);',
			'	editor.addEventListener("input", function() {',
			'		scheduleDraftSave();',
			'	});',
			'	editor.addEventListener("scroll", function() {',
			'		lineNumbers.scrollTop = editor.scrollTop;',
			'	});',
			'	window.addEventListener("resize", updateLineNumbers);',
			'	historyToggleButton.addEventListener("click", toggleHistoryPanel);',
			'	resetSampleButton.addEventListener("click", function() {',
			'		editor.value = DEFAULT_SAMPLE_SQL;',
			'		updateSelectionStatus();',
			'		updateLineNumbers();',
			'		scheduleDraftSave();',
			'	});',
			'	historyClearButton.addEventListener("click", clearHistory);',
			'	historyList.addEventListener("click", function(event) {',
			'		var target = event.target;',
			'		while (target && target !== historyList && !target.hasAttribute("data-history-index")) { target = target.parentNode; }',
			'		if (!target || target === historyList) { return; }',
			'		var index = parseInt(target.getAttribute("data-history-index"), 10);',
			'		var history = loadHistory();',
			'		if (history[index]) {',
			'			editor.value = history[index].sql;',
			'			updateLineNumbers();',
			'			scheduleDraftSave();',
			'		}',
			'	});',
			'	toggleSchemaButton.addEventListener("click", toggleSchemaHelper);',
			'	tablesTab.addEventListener("click", function() { setSchemaTab("tables"); });',
			'	joinsTab.addEventListener("click", function() { setSchemaTab("joins"); });',
			'	tableSearch.addEventListener("input", renderTableOptions);',
			'	tableSelect.addEventListener("change", function() { loadSchemaTable(tableSelect.value); });',
			'	fieldSearch.addEventListener("input", renderSchemaFields);',
			'	insertTableButton.addEventListener("click", function() {',
			'		if (selectedSchemaTable) { insertIntoEditor(selectedSchemaTable); }',
			'	});',
			'	clearSchemaButton.addEventListener("click", clearSchemaSelection);',
			'	schemaFields.addEventListener("click", function(event) {',
			'		var target = event.target;',
			'		if (target && target.className && String(target.className).indexOf("sqr-insert") !== -1) {',
			'			insertIntoEditor(target.getAttribute("data-insert") || "");',
			'		}',
			'	});',
			'	joinSuggestions.addEventListener("click", function(event) {',
			'		var target = event.target;',
			'		if (target && target.className && String(target.className).indexOf("sqr-join-insert") !== -1) {',
			'			insertIntoEditor(decodeURIComponent(target.getAttribute("data-insert") || ""));',
			'		}',
			'	});',
			'	output.addEventListener("click", function(event) {',
			'		var target = event.target;',
			'		if (target && target.id === "sqrCopyOutput") {',
			'			event.preventDefault();',
			'			copyRenderedOutput();',
			'			return;',
			'		}',
			'		if (target && target.id === "sqrPagePrev") { goToPage(-1); return; }',
			'		if (target && target.id === "sqrPageNext") { goToPage(1); return; }',
			'	});',
			'	limitMode.addEventListener("change", function() { rowLimit.disabled = limitMode.value === "all"; });',
			'	document.querySelectorAll("input[name=sqrFormat]").forEach(function(input) { input.addEventListener("change", render); });',
			'	runButton.addEventListener("click", runQuery);',
			'	clearResultsButton.addEventListener("click", clearResults);',
			'	downloadCsvButton.addEventListener("click", function() { if (lastResult) { download("suiteql-results.csv", toCsv(lastResult), "text/csv;charset=utf-8"); } });',
			'	downloadJsonButton.addEventListener("click", function() { if (lastResult) { download("suiteql-results.json", JSON.stringify(lastResult.records || [], null, 2), "application/json;charset=utf-8"); } });',
			'	editor.addEventListener("keydown", function(event) {',
			'		if (event.key === "Tab") {',
			'			handleTabKey(event);',
			'			return;',
			'		}',
			'		if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {',
			'			event.preventDefault();',
			'			runQuery();',
			'		}',
			'	});',
			'	restoreDraft();',
			'	updateSelectionStatus();',
			'	updateLineNumbers();',
			'	renderHistory();',
			'	populateSchemaTables();',
			'})();',
			'</script>'
		].join('\n');
	}

	return {
		onRequest: onRequest
	};
});

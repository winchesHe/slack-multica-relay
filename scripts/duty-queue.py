#!/usr/bin/env python3
"""只读生成每日值守的下一步计划；任务写入、交付验证和启动由值守 Agent 执行。"""
import argparse
import datetime as dt
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path


TERMINAL = {'delivered', 'duplicate', 'excluded', 'cs_followed', 'cancelled'}
STATES = TERMINAL | {'ready', 'investigating', 'confirmed', 'waiting_repair', 'suspended_external', 'skipped_failure', 'paused'}
NO_FIX_CLOSE_KINDS = {'already_fixed', 'investigation_invalidated', 'product_decision_required'}
STALE_REPO_ALIASES = {'second_desktop', 'moe/second_desktop'}
FINISHED_BATCHES = {'completed', 'finished_with_skips'}
STOPPED = {'cancelled', 'canceled', 'done'}
IN_FLIGHT = {'queued', 'dispatched', 'running', 'waiting_local_directory'}
PROTOCOL_VERSION = 2
ROUND_POLICY = 'investigate_all_then_repair'
ROUND_STATES = {'collecting', 'registering', 'investigating', 'ready_repair',
                'preparing_repair', 'repairing', 'completed'}
FIXABLE = {'confirmed', 'waiting_repair', 'delivered'}
# 工位轮次：每轮固定 2 或 4 张调查工位卡，候选结论写在工位卡评论里，清单写在原扫描评论里。
LANE_STORE = 'lane_comments'
LANE_COUNT = 2
ALLOWED_LANE_COUNTS = {2, 4}
ALLOWED_CONCURRENCY = (1, 2, 3, 4)
FAILURE_POLICY = 'retry_2_then_skip_v1'
RETRY_LIMIT = 2
REPAIR_CONTINUATION_LIMIT = 3
RECORD_MARKER = 'daily-investigation:v3'
MANIFEST_MARKER = 'daily-round-manifest:v3'
PLACEHOLDERS = {'pending', 'pending-upload', 'pending_upload', 'tbd', 'todo', 'none', 'null'}


class QueueError(ValueError):
    pass


def meta(issue, key):
    value = (issue.get('metadata') or {}).get(key)
    if value is None:
        return {}
    try:
        value = json.loads(value) if isinstance(value, str) else value
    except json.JSONDecodeError as error:
        raise QueueError(f"{issue['id']} 的 {key} 无法解析") from error
    if not isinstance(value, dict):
        raise QueueError(f"{issue['id']} 的 {key} 不是对象")
    return value


def timestamp(value):
    try:
        result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        if result.tzinfo is None:
            raise ValueError
        return result
    except (AttributeError, TypeError, ValueError) as error:
        raise QueueError('时间必须包含有效时区') from error


def text(value):
    return isinstance(value, str) and bool(value.strip())


def source_tokens(value):
    """从来源链接或证据版本中提取可比对的来源标识（如 Intercom 会话 ID、Canny 帖标识）。"""
    if not isinstance(value, str) or not value:
        return set()
    tokens = {f'intercom:{m}' for m in re.findall(r'(?:intercom:|/conversation/)(\d+)', value)}
    tokens |= {f'canny:{m}' for m in re.findall(r'(?:canny\.io/[^/]+/p/|canny:)([^/?#\s;@]+)', value)}
    return tokens


def valid_source_anchor(item, entry=None):
    """核对调查记录与候选清单的来源链接/标识是否一致；清单缺少 sourceUrl 时向后兼容。"""
    if not isinstance(entry, dict) or not text(entry.get('sourceUrl')):
        return True
    expected_url = entry['sourceUrl'].strip()
    if text(item.get('sourceUrl')) and item['sourceUrl'].strip() != expected_url:
        return False
    expected_tokens = source_tokens(expected_url)
    has_evidence = (item.get('state') not in {None, 'ready', 'investigating', 'skipped_failure'}
                    or (concluded(item) and item.get('state') != 'skipped_failure')
                    or text(item.get('sourceUrl')) or text(item.get('evidenceRevision')))
    if expected_tokens and has_evidence:
        actual_tokens = source_tokens(item.get('sourceUrl')) | source_tokens(item.get('evidenceRevision'))
        if not (expected_tokens & actual_tokens):
            return False
    return True


def valid_external_block(item):
    block = item.get('blocker') or {}
    if not isinstance(block, dict):
        return False
    attempts = block.get('attempts') or {}
    if not isinstance(attempts, dict):
        return False
    required = ('missingEvidence', 'resumeCondition', 'evidenceRevision')
    if (block.get('kind') != 'external_evidence' or not all(text(block.get(k)) for k in required)
            or block.get('evidenceRevision') != item.get('evidenceRevision')):
        return False
    # 每一项都是实际调查记录的引用；不适用时引用解释原因的段落，不能用布尔值代替证据。
    if not all(text(attempts.get(k)) for k in ('source', 'implementation', 'data', 'verification')):
        return False
    try:
        return timestamp(block['nextCheckAt']) >= timestamp(block['checkedAt']) + dt.timedelta(days=1)
    except (KeyError, QueueError):
        return False


def valid_main_check(main_check):
    """校验确认可修项的 origin/main 最新基线核对结构，防止读过期本地目录或漏查近期已合并 PR。"""
    if not isinstance(main_check, dict):
        return False
    repo = main_check.get('targetRepo')
    sha = main_check.get('verifiedMainSha')
    if not text(repo) or repo.strip().lower() in STALE_REPO_ALIASES:
        return False
    if not isinstance(sha, str) or re.fullmatch(r'[0-9a-f]{7,40}', sha.strip()) is None:
        return False
    return (main_check.get('stillReproducibleOnMain') is True
            and main_check.get('recentPrChecked') is True)


def valid_confirmation(item):
    proof = item.get('verification') or {}
    if not (isinstance(proof, dict) and proof.get('fixable') is True
            and proof.get('productDecisionRequired') is False
            and all(text(proof.get(k)) for k in ('expectedBehaviorRef', 'observedDeviationRef', 'dedupeRef'))):
        return False
    # 明确已修复或主干不再复现的候选禁止进入 confirmed。
    if proof.get('alreadyFixed') is True or proof.get('stillReproducibleOnMain') is False:
        return False
    if 'mainCheck' in proof and proof.get('mainCheck') is not None:
        if not text(proof.get('customerSymptomLinkRef')) or not valid_main_check(proof.get('mainCheck')):
            return False
    return True


def verified_delivery(batch, bug_issue):
    bug = meta(bug_issue, 'dailyBug') if bug_issue else {}
    version = bug.get('deliveryVersion')
    if (not bug_issue or bug.get('completeDelivery') is not True or bug.get('state') != 'delivered'
            or type(version) is not int or version < 1):
        return False
    for receipt in batch.get('completedDeliveries') or []:
        if receipt.get('issueId') != bug_issue['id'] or receipt.get('deliveryVersion') != version:
            continue
        report, delivery = receipt.get('report') or {}, receipt.get('delivery') or {}
        if (delivery.get('readbackVerified') is True
                and valid_attachment_id(report.get('multicaAttachmentId')) and text(delivery.get('permalink'))
                and text(receipt.get('pr')) and re.fullmatch(r'[0-9a-f]{7,40}', receipt.get('prHead') or '')):
            return True
    return False


def verified_block(batch, bug_issue):
    """受阻原因、继续条件和已回读的 Slack 受阻通知齐全，队列才可越过该项；受阻不计为交付。"""
    bug = meta(bug_issue, 'dailyBug') if bug_issue else {}
    block = bug.get('blocker')
    if (not bug_issue or bug.get('state') != 'blocked' or not isinstance(block, dict)
            or not all(text(block.get(key)) for key in ('kind', 'reason', 'resumeCondition'))):
        return False
    return any(isinstance(notice, dict) and notice.get('issueId') == bug_issue['id']
               and notice.get('readbackVerified') is True and text(notice.get('permalink'))
               for notice in batch.get('blockNotices') or [])


def verified_no_fix_close(batch, bug_issue):
    """已核实无需改码（主干/生产已修复、调查假设证伪或需产品决策）时，任务留档并写入父批次 noFixClosures 即可静默推进，无需发 Slack 受阻通知。"""
    bug = meta(bug_issue, 'dailyBug') if bug_issue else {}
    close = bug.get('noFixClose')
    if (not bug_issue or bug.get('state') != 'closed_no_fix' or not isinstance(close, dict)
            or close.get('kind') not in NO_FIX_CLOSE_KINDS
            or not all(text(close.get(key)) for key in ('reason', 'evidenceRef'))):
        return False
    return any(isinstance(entry, dict) and entry.get('issueId') == bug_issue['id']
               and entry.get('kind') == close['kind'] and text(entry.get('reason'))
               for entry in batch.get('noFixClosures') or [])


def covers_queue(bug_ids, delivered, blocked, closed_no_fix=None):
    """完整交付、受阻与无需改码结案三组须互不重叠且恰好覆盖固定队列；受阻项解除并交付后从 blocked 移入 delivered。"""
    closed_no_fix = [] if closed_no_fix is None else closed_no_fix
    if not isinstance(delivered, list) or not isinstance(blocked, list) or not isinstance(closed_no_fix, list):
        return False
    settled = delivered + blocked + closed_no_fix
    return (all(isinstance(key, str) for key in settled)
            and len(set(settled)) == len(settled)
            and sorted(settled) == sorted(bug_ids))


def order(issue):
    item = meta(issue, 'dailyInvestigation')
    return (item.get('feedbackDate') or '', issue.get('created_at') or '', issue['id'])


def candidate_set_hash(candidate_ids):
    """仅保留给历史逐条调查轮次（无评论清单）校验固定身份集合。"""
    payload = json.dumps(sorted(candidate_ids), ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def valid_attachment_id(value):
    """附件回执只需非空且非待上传或模板占位符的真实 attachmentId，不再要求手抄 SHA-256。"""
    if not text(value):
        return False
    normalized = value.strip()
    if normalized.lower() in PLACEHOLDERS:
        return False
    return not (normalized.startswith('<') and normalized.endswith('>'))


def verified_record(record):
    return isinstance(record, dict) and valid_attachment_id(record.get('attachmentId'))


def valid_failure_skip(item):
    """执行失败只结束本轮调度，不证明 Bug；完整保留三次运行与恢复位置。"""
    skip = item.get('failureSkip')
    if not isinstance(skip, dict):
        return False
    runs = skip.get('runIds')
    return (skip.get('retryLimit') == RETRY_LIMIT and isinstance(runs, list)
            and len(runs) == RETRY_LIMIT + 1 and all(text(key) for key in runs)
            and len(set(runs)) == len(runs)
            and all(text(skip.get(key)) for key in ('reason', 'resumeCondition', 'skippedAt'))
            and text(item.get('nextAction')))


def concluded(item):
    """本轮处理须有对应版本的结论报告，或有界重试后保留的失败跳过记录。"""
    state = item.get('state')
    if state == 'skipped_failure':
        return valid_failure_skip(item)
    record = item.get('investigationRecord') or {}
    done = (verified_record(record) and text(item.get('evidenceRevision'))
            and record.get('evidenceRevision') == item['evidenceRevision'])
    if state in FIXABLE:
        return done and valid_confirmation(item)
    if state == 'suspended_external':
        return done and valid_external_block(item)
    if state in {'duplicate', 'excluded', 'cs_followed'}:
        return done and text(item.get('conclusionRef'))
    return False


def lane_store(scan):
    return meta(scan, 'dailyRound').get('investigationStore') == LANE_STORE


def record_id(round_id, candidate_id):
    """工位轮次没有逐条调查任务；修复项以「轮次:候选」作为调查记录身份。"""
    return f'{round_id}:{candidate_id}'


def comment_records(issue, marker, agent_id):
    """读取值守 Agent 写入的结构化评论（首行标记 + 一个 json 代码块），或显式 manualOverride=true 的人工覆写记录，按创建时间排序。"""
    records = []
    for comment in issue.get('_comments') or []:
        content = comment.get('content') or ''
        if not content.startswith('<!-- ' + marker + ' '):
            continue
        is_agent = comment.get('author_type') == 'agent' and comment.get('author_id') == agent_id
        # 仅在调查记录标记下允许人工成员通过显式 manualOverride=true 覆写结论，普通人类同格式评论仍忽略。
        is_member_override = marker == RECORD_MARKER and comment.get('author_type') == 'member'
        if not (is_agent or is_member_override):
            continue
        match = re.search(r'```json\n(.*?)\n```', content, re.S)
        try:
            value = json.loads(match.group(1)) if match else None
        except json.JSONDecodeError as error:
            if is_agent:
                raise QueueError(f"{issue['id']} 的 {marker} 记录无法解析") from error
            continue
        if not isinstance(value, dict):
            if is_agent:
                raise QueueError(f"{issue['id']} 的 {marker} 记录不是对象")
            continue
        if is_member_override and value.get('manualOverride') is not True:
            continue
        records.append((comment.get('created_at') or '', value))
    return sorted(records, key=lambda pair: pair[0])


def expected_lane_count(scan):
    count = meta(scan, 'dailyExecution').get('laneCount')
    if type(count) is int and count in ALLOWED_LANE_COUNTS:
        return count
    ids = meta(scan, 'dailyRound').get('laneIssueIds')
    if isinstance(ids, list) and len(ids) in ALLOWED_LANE_COUNTS:
        return len(ids)
    return LANE_COUNT


def round_lanes(scan, issues, agent_id):
    info = meta(scan, 'dailyRound')
    expected = expected_lane_count(scan)
    rows = [row for row in issues if meta(row, 'dailyLane').get('roundId') == scan['id']]
    ids = info.get('laneIssueIds')
    if (not isinstance(ids, list) or len(ids) != expected or len(rows) != expected
            or sorted(row['id'] for row in rows) != sorted(ids)):
        raise QueueError('本轮调查工位数量或登记与原扫描不一致')
    lanes = sorted(rows, key=lambda row: meta(row, 'dailyLane').get('lane') or 0)
    for number, row in enumerate(lanes, 1):
        lane = meta(row, 'dailyLane')
        if (lane.get('schemaVersion') != 1 or lane.get('mode') != 'investigate_lane' or lane.get('lane') != number
                or row.get('parent_issue_id') != scan['id']):
            raise QueueError('调查工位协议、编号或真实父任务无效')
        if row.get('assignee_id') not in (None, agent_id):
            raise QueueError('调查工位已交由其他执行者，不能接管')
        if row.get('status') in {'cancelled', 'canceled'}:
            raise QueueError('调查工位被人工取消，须核对决定，不能当作调查完成')
    return lanes


def round_manifest(scan, agent_id):
    records = comment_records(scan, MANIFEST_MARKER, agent_id)
    manifest = records[-1][1] if records else {}
    entries = manifest.get('candidates')
    if (manifest.get('roundId') != scan['id'] or not isinstance(entries, list)
            or not all(isinstance(entry, dict) and text(entry.get('candidateId')) and text(entry.get('feedbackDate'))
                       for entry in entries)):
        raise QueueError('本轮清单评论缺失或格式无效')
    return entries


def _normalize_lane_record(item):
    """兼容读取已切回 v2 修复轮次的原 v3 工位调查记录（conclusion/report）。"""
    if item.get('protocolVersion') == 3 and 'conclusion' in item and 'state' not in item:
        normalized = {**item, 'state': item['conclusion']}
        report = item.get('report')
        if isinstance(report, dict) and 'investigationRecord' not in normalized:
            normalized['investigationRecord'] = {
                'attachmentId': report.get('attachmentId'),
                'evidenceRevision': item.get('evidenceRevision'),
            }
        return normalized
    return item


def lane_round_candidates(scan, issues, agent_id):
    """工位轮次：清单来自原扫描评论，结论取两个工位中同一候选最新的记录。"""
    info = meta(scan, 'dailyRound')
    entries = round_manifest(scan, agent_id)
    ids = [entry['candidateId'] for entry in entries]
    if type(info.get('candidateCount')) is not int or len(ids) != info['candidateCount'] or len(set(ids)) != len(ids):
        raise QueueError('本轮候选数量或身份与冻结清单不一致')
    lanes = round_lanes(scan, issues, agent_id)
    found = []
    for lane in lanes:
        for created, item in comment_records(lane, RECORD_MARKER, agent_id):
            item = _normalize_lane_record(item)
            if item.get('roundId') != scan['id'] or item.get('candidateId') not in ids:
                raise QueueError('工位记录不属于本轮冻结清单')
            found.append((created, item, lane))
    latest = {item['candidateId']: (item, lane) for _, item, lane in sorted(found, key=lambda entry: entry[0])}
    rows, pending = [], []
    seen_attachments, seen_intercom = {}, {}
    enforce_unique = info.get('investigationComplete') is not True
    for entry in sorted(entries, key=lambda value: (value['feedbackDate'], value['candidateId'])):
        default = {'schemaVersion': 1, 'mode': 'investigate', 'roundId': scan['id'], 'sourceScanId': scan['id'],
                   'candidateId': entry['candidateId'], 'feedbackDate': entry['feedbackDate'], 'state': 'ready'}
        item, lane = latest.get(entry['candidateId'], (default, None))
        if (item.get('schemaVersion') != 1 or item.get('mode') != 'investigate'
                or item.get('sourceScanId') != scan['id'] or item.get('state') not in STATES):
            raise QueueError('工位调查记录协议或状态无效')
        if (item['state'] == 'skipped_failure'
                and meta(scan, 'dailyExecution').get('investigationFailurePolicy') != FAILURE_POLICY):
            raise QueueError('本轮未启用有限重试与失败跳过协议')
        if item['state'] in {'paused', 'cancelled'}:
            raise QueueError('本轮包含人工暂停或取消项，须核对决定，不能当作调查完成')
        if not valid_source_anchor(item, entry):
            raise QueueError('工位调查记录的来源锚点与候选清单不一致')
        if enforce_unique and concluded(item) and item['state'] != 'skipped_failure':
            rec = item.get('investigationRecord') or {}
            att_id = rec.get('attachmentId')
            if text(att_id):
                if att_id in seen_attachments:
                    raise QueueError('不同候选复用了同一份调查报告或来源会话证据')
                seen_attachments[att_id] = entry['candidateId']
            if item['state'] in FIXABLE:
                intercom_tokens = [tok for tok in source_tokens(item.get('evidenceRevision'))
                                   if tok.startswith('intercom:')]
                if len(intercom_tokens) == 1:
                    if intercom_tokens[0] in seen_intercom:
                        raise QueueError('不同候选复用了同一份调查报告或来源会话证据')
                    seen_intercom[intercom_tokens[0]] = entry['candidateId']
        row = {'id': record_id(scan['id'], entry['candidateId']), 'project_id': scan.get('project_id'),
               'workspace_id': scan.get('workspace_id'), 'parent_issue_id': scan['id'],
               'assignee_id': scan.get('assignee_id'), 'status': 'in_progress',
               'identifier': (lane or {}).get('identifier'), 'title': '反馈调查｜' + (entry.get('summary') or entry['candidateId']),
               'created_at': scan.get('created_at'), 'laneIssueId': (lane or {}).get('id'),
               'metadata': {'dailyInvestigation': item}}
        rows.append(row)
        if not concluded(item):
            pending.append(row)
    return rows, pending


def round_candidates(scan, issues, agent_id):
    """用冻结清单的身份摘要核对完整登记，防止少登记一项后提前进入修复。"""
    round_info = meta(scan, 'dailyRound')
    if (round_info.get('schemaVersion') != 1 or round_info.get('policy') != ROUND_POLICY
            or round_info.get('state') not in ROUND_STATES):
        raise QueueError('本轮调查协议或阶段无效')
    if not verified_record(round_info.get('candidateManifest')):
        raise QueueError('本轮冻结清单缺少真实附件回执')
    if lane_store(scan):
        return lane_round_candidates(scan, issues, agent_id)
    rows = [row for row in issues if meta(row, 'dailyInvestigation').get('roundId') == scan['id']]
    identities = [meta(row, 'dailyInvestigation')['candidateId'] for row in rows]
    if (type(round_info.get('candidateCount')) is not int or round_info['candidateCount'] < 0
            or len(rows) != round_info['candidateCount'] or len(set(identities)) != len(rows)
            or (text(round_info.get('candidateSetSha256'))
                and candidate_set_hash(identities) != round_info.get('candidateSetSha256'))):
        raise QueueError('本轮候选数量或身份与冻结清单不一致')
    pending = []
    for row in sorted(rows, key=order):
        item = meta(row, 'dailyInvestigation')
        if item.get('sourceScanId') != scan['id'] or row.get('parent_issue_id') != scan['id']:
            raise QueueError('本轮调查任务与真实原扫描关系不一致')
        if row.get('assignee_id') not in (None, agent_id):
            raise QueueError('本轮调查已交由其他执行者，不能接管')
        if row.get('status') in {'cancelled', 'canceled'} or item['state'] in {'paused', 'cancelled'}:
            raise QueueError('本轮包含人工暂停或取消项，须核对决定，不能当作调查完成')
        if not concluded(item):
            if row.get('status') == 'done':
                raise QueueError('已关闭调查缺少有效结论与证据，不能作为调查完成或自动重开')
            pending.append(row)
    return rows, pending


def round_plan(scan, issues, by_id, agent_id):
    info = meta(scan, 'dailyRound')
    if info.get('schemaVersion') != 1 or info.get('policy') != ROUND_POLICY or info.get('state') not in ROUND_STATES:
        raise QueueError('本轮调查协议或阶段无效')
    if info['state'] == 'collecting':
        return {'action': 'collect_sources', 'issueId': scan['id'], 'reason': '先完成本轮来源读取，成功窗口不重采'}
    if info.get('registrationComplete') is not True:
        return {'action': 'register_round', 'issueId': scan['id'], 'reason': '只登记本轮冻结清单，不导入历史积压'}
    rows, pending = round_candidates(scan, issues, agent_id)
    if pending:
        if info.get('investigationComplete') is True or info['state'] in {'preparing_repair', 'repairing'}:
            raise QueueError('调查完成标记与逐条证据矛盾，禁止提前修复')
        if lane_store(scan):
            return {'action': 'investigate_lanes', 'issueId': scan['id'], 'roundId': scan['id'],
                    'remaining': len(pending), 'reason': '工位调查由 duty-dispatch.py 领取与续跑，不按单条计划启动'}
        return {'action': 'investigate', 'issueId': pending[0]['id'], 'roundId': scan['id'],
                'remaining': len(pending), 'reason': '先调查完本轮全部候选，已确认项暂不启动修复'}
    if info.get('investigationComplete') is not True or not verified_record(info.get('investigationIndex')):
        return {'action': 'finalize_round', 'issueId': scan['id'], 'reason': '逐条调查已留档，先汇总并回读本轮完整调查索引'}
    confirmed = [row for row in rows if meta(row, 'dailyInvestigation')['state'] in FIXABLE]
    if meta(scan, 'dailyScan').get('coverageComplete') is not True:
        return {'action': 'attention', 'issueId': scan['id'], 'reason': '已保留调查结论；原扫描缺源，只恢复失败来源后修复'}
    if not confirmed:
        return {'action': 'complete_round', 'issueId': scan['id'], 'reason': '本轮全部调查完成，无新增可修项'}
    batch = meta(scan, 'dailyBatch')
    if not batch.get('bugIds'):
        return {'action': 'prepare_round_repair', 'issueId': scan['id'],
                'investigationIds': [row['id'] for row in sorted(confirmed, key=order)],
                'reason': '全部调查已结束，为已确认项登记唯一固定修复队列；部分登记先恢复现场'}
    bugs = round_bugs(scan, confirmed, by_id)
    bug_ids = batch['bugIds']
    # 跳过结果原本保存在 outcome；兼容既有 state 写法，不能将跳过项当作完整交付。
    if (batch.get('state') == 'finished_with_skips'
            or (batch.get('state') == 'completed' and batch.get('outcome') == 'finished_with_skips')):
        return {'action': 'complete_round', 'issueId': scan['id'], 'outcome': 'finished_with_skips',
                'reason': '保留真人跳过与未完成范围，不将跳过项标为完整交付'}
    delivered, blocked = batch.get('deliveredBugIds'), batch.get('blockedBugIds') or []
    closed_no_fix = batch.get('closedNoFixBugIds') or []
    if blocked:
        expected_outcome = 'finished_with_blocked'
    elif closed_no_fix and not delivered:
        expected_outcome = 'finished_no_fix_needed'
    else:
        expected_outcome = 'engineering_delivery_completed'
    def _settled_ok(bug):
        if bug['id'] in (delivered or []):
            return verified_delivery(batch, bug)
        if bug['id'] in blocked:
            return verified_block(batch, bug)
        return verified_no_fix_close(batch, bug)
    if (batch.get('state') != 'completed' or batch.get('outcome') != expected_outcome
            or not covers_queue(bug_ids, delivered, blocked, closed_no_fix)
            or not all(_settled_ok(bug) for bug in bugs)):
        raise QueueError('本轮修复尚未完整交付、结案或受阻通知未核验，不能结束本轮')
    if blocked:
        res = {'action': 'complete_round', 'issueId': scan['id'], 'outcome': 'finished_with_blocked',
               'blockedIssueIds': blocked, 'reason': '固定队列已结束；受阻项保留现场，真人解除后在原任务补完'}
        if closed_no_fix:
            res['closedNoFixIssueIds'] = closed_no_fix
        return res
    if expected_outcome == 'finished_no_fix_needed':
        return {'action': 'complete_round', 'issueId': scan['id'], 'outcome': 'finished_no_fix_needed',
                'closedNoFixIssueIds': closed_no_fix, 'reason': '固定队列全部核实无需改码并已留档结案'}
    res = {'action': 'complete_round', 'issueId': scan['id'], 'reason': '本轮全部调查与固定修复交付已核验'}
    if closed_no_fix:
        res['closedNoFixIssueIds'] = closed_no_fix
    return res


def round_bugs(scan, confirmed, by_id):
    batch = meta(scan, 'dailyBatch')
    confirmed_by_id = {row['id']: row for row in confirmed}
    bug_ids = batch['bugIds']
    if not isinstance(bug_ids, list) or len(set(bug_ids)) != len(bug_ids) or batch.get('total') != len(bug_ids):
        raise QueueError('本轮固定修复清单数量无效')
    bugs = [by_id.get(key) for key in bug_ids]
    for index, bug in enumerate(bugs, 1):
        item = meta(bug, 'dailyBug') if bug else {}
        if (not bug or bug.get('parent_issue_id') != scan['id'] or item.get('batchId') != scan['id']
                or item.get('mode') != 'bug' or item.get('index') != index or item.get('total') != len(bug_ids)):
            raise QueueError('本轮修复任务缺失或真实父子关系、队列位置错误')
        investigation = confirmed_by_id.get(item.get('investigationIssueId'))
        if not investigation or item.get('candidateId') != meta(investigation, 'dailyInvestigation')['candidateId']:
            expected_id = next(
                (row['id'] for row in confirmed
                 if meta(row, 'dailyInvestigation').get('candidateId') == item.get('candidateId')),
                None,
            )
            raise QueueError(
                f"修复任务与已确认调查的候选身份不一致"
                f"（bug={bug.get('identifier') or bug['id']}, "
                f"actual={item.get('investigationIssueId')}, expected={expected_id}）"
            )
    related = [meta(bug, 'dailyBug').get('investigationIssueId') for bug in bugs]
    if len(set(related)) != len(related) or set(related) != set(confirmed_by_id):
        raise QueueError('修复队列与本轮确认项不一致')
    return bugs


def batch_plan(batch_issue, issues, by_id, agent_id):
    """固定修复批次的当前位置；调查门槛、队列游标和父子关系任一不符都停下核对。"""
    batch = meta(batch_issue, 'dailyBatch')
    scan = by_id.get(batch.get('sourceScanId')) if batch.get('mode') == 'repair' else batch_issue
    if scan and meta(scan, 'dailyRound'):
        info = meta(scan, 'dailyRound')
        if info.get('registrationComplete') is not True:
            raise QueueError('调查清单尚未登记完成，禁止启动或恢复修复')
        members, pending = round_candidates(scan, issues, agent_id)
        if (pending or info.get('investigationComplete') is not True
                or not verified_record(info.get('investigationIndex'))
                or meta(scan, 'dailyScan').get('coverageComplete') is not True):
            raise QueueError('本轮全部调查及来源覆盖尚未完成，禁止启动或恢复修复')
        round_bugs(scan, [row for row in members if meta(row, 'dailyInvestigation')['state'] in FIXABLE], by_id)
    if batch.get('mode') == 'repair' and not batch.get('bugIds'):
        return {'action': 'reconcile_repair', 'batchId': batch_issue['id'],
                'issueId': batch.get('investigationIssueId'), 'reason': '恢复已登记批次的子项与队列，不重复建批次'}
    bug_ids, index = batch['bugIds'], batch.get('index')
    if (not isinstance(bug_ids, list) or len(set(bug_ids)) != len(bug_ids)
            or batch.get('total') != len(bug_ids) or type(index) is not int
            or not 1 <= index <= len(bug_ids) or batch.get('currentIssueId') != bug_ids[index - 1]):
        raise QueueError('固定修复队列的 total、index 或 currentIssueId 不一致')
    current = by_id.get(batch['currentIssueId'])
    if not current or current.get('parent_issue_id') != batch_issue['id']:
        raise QueueError('当前修复任务缺失或真实父子关系不符')
    if current.get('assignee_id') not in (None, agent_id):
        raise QueueError('当前修复项已交由其他执行者，不能接管')
    bug = meta(current, 'dailyBug')
    if bug.get('batchId') != batch_issue['id'] or bug.get('index') != index or bug.get('total') != len(bug_ids):
        raise QueueError('当前 Bug 与固定批次位置不符')
    revision = meta(scan, 'dailyExecution').get('schedulerRevision') if scan else None
    block_can_advance = (text(revision) and revision not in {
        '701a7303acb6da9b4ce40e1838aafa0922b8a22a', '06de955418985ebbe13997447a0949fb3f19e12f'}
        and verified_block(batch, current))
    # 新轮次的单项受阻不等于人工暂停整轮；旧轮次仍保持原授权边界。
    if (batch.get('state') in ('paused', 'cancelled') or current.get('status') in STOPPED
            or batch.get('state') == 'blocked' and not block_can_advance):
        return {'action': 'attention', 'issueId': current['id'], 'reason': '按原修复流程恢复阻塞，不绕过交付门槛或真人暂停'}
    if verified_delivery(batch, current):
        return {'action': 'advance_after_delivery', 'issueId': current['id'], 'batchId': batch_issue['id'],
                'nextIssueId': bug_ids[index] if index < len(bug_ids) else None,
                'reason': '当前版本完整交付已回读，只补队列接续，不重复修复或等待人工审查'}
    if verified_no_fix_close(batch, current):
        return {'action': 'advance_after_no_fix', 'issueId': current['id'], 'batchId': batch_issue['id'],
                'nextIssueId': bug_ids[index] if index < len(bug_ids) else None,
                'reason': '已核实无需改码并留档结案，静默接下一项或结束批次，不发送受阻告警'}
    if verified_block(batch, current):
        return {'action': 'advance_after_block', 'issueId': current['id'], 'batchId': batch_issue['id'],
                'nextIssueId': bug_ids[index] if index < len(bug_ids) else None,
                'reason': '受阻通知已回读，按固定顺序接下一项或结束批次，不等待真人解除'}
    return {'action': 'resume_repair', 'issueId': current['id'], 'batchId': batch_issue['id']}


def round_scoped_plan(round_id, issues, runs, by_id, active_batches, agent_id, current_issue_id):
    """限定轮次只规划自己：其它轮次的调查与修复不挡本轮调查，修复队列仍全局一次只登记一条。"""
    scan = by_id.get(round_id)
    if not scan or not meta(scan, 'dailyRound') or scan.get('status') in STOPPED:
        raise QueueError('限定轮次的计划只适用于未关闭的调查轮次')
    own = next((issue for issue in active_batches if issue['id'] == round_id), None)
    if own:
        current = meta(own, 'dailyBatch').get('currentIssueId')
        # 只有另一个运行正在执行本批次当前项时才让出，返工、回告和其它轮次调查不占修复队列。
        if current != current_issue_id and any(
                run.get('issue_id') == current and run.get('status') in IN_FLIGHT and run.get('agent_id') == agent_id
                for run in runs):
            return {'action': 'wait', 'issueId': current, 'reason': '本批次当前项已有运行，释放当前名额'}
        return batch_plan(own, issues, by_id, agent_id)
    plan = round_plan(scan, issues, by_id, agent_id)
    others = [issue for issue in active_batches if issue['id'] != round_id]
    if plan['action'] == 'prepare_round_repair' and others:
        return {'action': 'wait_repair_slot', 'issueId': scan['id'], 'blockingBatchId': others[0]['id'],
                'reason': '其它轮次修复队列未结束；本轮结论已保留，待其结束后由 release-repair 唤起登记'}
    return plan


def next_action(issues, runs, *, project_id, agent_id, current_issue_id=None, now=None, round_id=None):
    """只使用已保存的事实决策，不把计划当作已启动，也不改变固定批次的游标。"""
    now = now or dt.datetime.now(dt.timezone.utc)
    by_id = {}
    investigations, batches = [], []
    for issue in issues:
        if issue.get('project_id') != project_id or not text(issue.get('id')) or issue['id'] in by_id:
            raise QueueError('任务不属于目标项目、缺少 ID 或出现重复 ID')
        by_id[issue['id']] = issue
        item, batch = meta(issue, 'dailyInvestigation'), meta(issue, 'dailyBatch')
        if item:
            if item.get('schemaVersion') != 1 or item.get('mode') != 'investigate':
                raise QueueError(f"{issue['id']} 的调查协议不支持")
            if item.get('state') not in STATES or not text(item.get('candidateId')):
                raise QueueError(f"{issue['id']} 的候选身份或状态无效")
            if item.get('state') not in TERMINAL | {'paused'} and issue.get('status') not in STOPPED:
                investigations.append(issue)
        if (batch.get('mode') in ('scan', 'repair') and batch.get('bugIds')) or batch.get('mode') == 'repair':
            batches.append(issue)

    identities = [meta(issue, 'dailyInvestigation')['candidateId'] for issue in investigations]
    if len(identities) != len(set(identities)):
        raise QueueError('同一候选存在多个未结束调查任务，须先归并')
    active_batches = [issue for issue in batches if meta(issue, 'dailyBatch').get('state') not in FINISHED_BATCHES
                      and issue.get('status') not in STOPPED]
    if round_id is not None:
        if len(active_batches) > 1:
            raise QueueError('存在多个未结束固定修复批次，不能另起任务')
        return round_scoped_plan(round_id, issues, runs, by_id, active_batches, agent_id, current_issue_id)
    for run in runs:
        if (run.get('status') in IN_FLIGHT and run.get('issue_id') != current_issue_id
                and run.get('agent_id') == agent_id):
            return {'action': 'wait', 'issueId': run['issue_id'], 'reason': '已有排队或运行中的任务，释放当前名额'}
    if len(active_batches) > 1:
        raise QueueError('存在多个未结束固定修复批次，不能另起任务')
    if active_batches:
        return batch_plan(active_batches[0], issues, by_id, agent_id)

    rounds = [issue for issue in issues if meta(issue, 'dailyRound')
              and meta(issue, 'dailyRound').get('state') != 'completed' and issue.get('status') not in STOPPED]
    if len(rounds) > 1:
        raise QueueError('存在多个未完成调查轮次，须核对现场，不能合并或跳过本轮')
    if rounds:
        return round_plan(rounds[0], issues, by_id, agent_id)
    return {'action': 'idle', 'reason': '没有未完成的新流程轮次；历史待调查及附件不自动恢复或导入'}


def query(cli, args):
    try:
        result = subprocess.run(cli + args + ['--output', 'json'], check=True, capture_output=True, text=True)
        return json.loads(result.stdout)
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as error:
        # CLI 输出可能包含来源原文或配置，失败时不回显。
        raise QueueError('Multica 只读查询失败，请检查 CLI 身份与目标') from error


def belongs_to_round(issue, round_id):
    return (issue.get('id') == round_id or issue.get('parent_issue_id') == round_id
            or meta(issue, 'dailyInvestigation').get('roundId') == round_id
            or meta(issue, 'dailyLane').get('roundId') == round_id
            or meta(issue, 'dailyBug').get('batchId') == round_id)


def attach_comments(issues, fetch, include_finished=False, round_id=None):
    """为工位轮次的原扫描与工位卡附上评论（`_comments`），供清单与逐条结论读取；其它任务不读评论。"""
    rounds = set()
    for issue in issues:
        if round_id is not None and issue['id'] != round_id:
            continue
        info, batch = meta(issue, 'dailyRound'), meta(issue, 'dailyBatch')
        unfinished = info.get('state') != 'completed' or (batch.get('bugIds') and batch.get('state') not in FINISHED_BATCHES)
        if lane_store(issue) and (include_finished or unfinished or issue['id'] == round_id):
            rounds.add(issue['id'])
    for issue in issues:
        if issue['id'] in rounds or meta(issue, 'dailyLane').get('roundId') in rounds:
            comments = fetch(issue['id'])
            if not isinstance(comments, list):
                raise QueueError('评论响应不完整')
            issue['_comments'] = comments
    return issues


def snapshot(cli, project_id, agent_id, current_issue_id, round_id=None):
    project = query(cli, ['project', 'get', project_id])
    agent = query(cli, ['agent', 'get', agent_id])
    # 工位轮次支持 1..4 并发（修复队列仍由调度器锁死全局一次一项）。
    if project.get('id') != project_id or agent.get('id') != agent_id or agent.get('max_concurrent_tasks') not in ALLOWED_CONCURRENCY:
        raise QueueError('项目/Agent 身份不符或 Agent 并发不在允许范围（1-4）')
    issues, offset, total = [], 0, None
    while True:
        page = query(cli, ['issue', 'list', '--project', project_id, '--limit', '100', '--offset', str(offset),
                           '--sort', 'created_at', '--direction', 'asc'])
        rows = page.get('issues')
        if (not isinstance(rows, list) or type(page.get('has_more')) is not bool
                or type(page.get('total')) is not int or page.get('offset') != offset):
            raise QueueError('任务分页响应不完整')
        total = page['total'] if total is None else total
        if page['total'] != total:
            raise QueueError('读取期间项目任务数量变化，请重新读取')
        issues.extend(rows)
        if not page['has_more']:
            break
        if not rows:
            raise QueueError('任务分页未推进')
        offset += len(rows)
    if len(issues) != total:
        raise QueueError('任务分页总数不闭合')
    attach_comments(issues, lambda issue_id: query(cli, ['issue', 'comment', 'list', issue_id, '--full', '--compact']),
                    round_id=round_id)
    # 只查询正在交接/执行的现场，启动前还须即时回读所选任务。
    run_ids = set()
    for issue in issues:
        if round_id is not None and not belongs_to_round(issue, round_id):
            continue
        item, batch = meta(issue, 'dailyInvestigation'), meta(issue, 'dailyBatch')
        if (issue.get('status') == 'in_progress' or item.get('state') == 'investigating'
                or meta(issue, 'dailyLane').get('state') == 'investigating'):
            run_ids.add(issue['id'])
        if batch.get('state') not in FINISHED_BATCHES and batch.get('currentIssueId'):
            run_ids.add(batch['currentIssueId'])
    runs = []
    for issue_id in sorted(run_ids - {current_issue_id}):
        data = query(cli, ['issue', 'runs', issue_id, '--active'])
        if not isinstance(data, list):
            raise QueueError('活动运行响应不完整')
        runs.extend(data)
    return issues, runs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--server-url', required=True)
    parser.add_argument('--workspace-id', required=True)
    parser.add_argument('--project', required=True)
    parser.add_argument('--agent', required=True)
    parser.add_argument('--current-issue', required=True)
    parser.add_argument('--round-id', help='工位轮次必传：只规划该轮，不被其它轮次的调查或修复挡住')
    parser.add_argument('--snapshot', type=Path, help='离线验证：包含 issues 和 runs 的脱敏 JSON，不调用 CLI')
    args = parser.parse_args()
    try:
        if args.snapshot:
            data = json.loads(args.snapshot.read_text())
            issues, runs = data['issues'], data['runs']
        else:
            cli = ['multica', '--server-url', args.server_url, '--workspace-id', args.workspace_id]
            issues, runs = snapshot(cli, args.project, args.agent, args.current_issue, round_id=args.round_id)
        plan = next_action(issues, runs, project_id=args.project, agent_id=args.agent,
                           current_issue_id=args.current_issue, round_id=args.round_id)
        print(json.dumps({'protocolVersion': PROTOCOL_VERSION, **plan}, ensure_ascii=False))
    except (QueueError, OSError, KeyError, json.JSONDecodeError) as error:
        print(f'无法生成接续计划：{error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

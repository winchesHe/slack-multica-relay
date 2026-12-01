#!/usr/bin/env python3
"""调查调度：工位轮次每轮两张工位卡逐条领取候选，旧协议轮次按逐条调查任务补足两路；
以本机短锁和真实运行回读交接，不再切换 Agent 并发；修复队列全局一次一条。"""
import argparse
import contextlib
import datetime as dt
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


spec = importlib.util.spec_from_file_location('duty_queue', Path(__file__).with_name('duty-queue.py'))
queue = importlib.util.module_from_spec(spec)
spec.loader.exec_module(queue)
Error = queue.QueueError
LANE_POLICY = 'lane_investigation_serial_repair_v2'
ISSUE_POLICY = 'parallel_investigation_serial_repair_v1'
PROTOCOL_VERSION = 2


def execution(scan, revision, runtime):
    value = queue.meta(scan, 'dailyExecution')
    if value.get('policy') == LANE_POLICY:
        valid = value.get('laneCount') in queue.ALLOWED_LANE_COUNTS and queue.lane_store(scan)
    elif value.get('policy') == ISSUE_POLICY:
        valid = value.get('investigationConcurrency') == 2 and not queue.lane_store(scan)
    else:
        valid = False
    if (not valid or value.get('schemaVersion') != 1 or value.get('repairConcurrency') != 1
            or value.get('schedulerRevision') != revision or value.get('runtimeId') != runtime
            or re.fullmatch(r'[0-9a-f]{40}', revision) is None):
        raise Error('轮次执行协议、固定版本或 Runtime 不符；不得接管 701a730 串行轮次')
    return value


def check_runs(active, issue_ids, agent_id, runtime_id, workspace_id):
    """本轮任务上的运行必须属于本 Agent；同一任务只允许一个执行中加一个已排队的后继。"""
    for run in active:
        if run.get('issue_id') in issue_ids and (run.get('agent_id') != agent_id or run.get('runtime_id') != runtime_id
                                                 or run.get('workspace_id') != workspace_id):
            raise Error('本轮任务存在其它执行者或 Runtime 的运行')
    for issue_id in issue_ids:
        same_issue = [run for run in active if run.get('issue_id') == issue_id]
        successor = (len(same_issue) == 2 and sum(run['status'] == 'running' for run in same_issue) == 1
                     and sum(run['status'] in {'queued', 'dispatched'} for run in same_issue) == 1)
        if len(same_issue) > 1 and not successor:
            raise Error('同一任务存在多个活动运行，停止派发并保留现场')


def finalize_plan(round_id, current_issue, current_run, active, member_ids, total):
    """调查全部留档后由原扫描唯一汇总。最后一个调查运行在退出前已排汇总后继，后继可能在它退出前开跑；
    此时原扫描再排一个自身后继后退出，等调查运行全部退出再汇总，避免两边都退出后无人接手。"""
    if current_issue == round_id:
        if any(run['issue_id'] == round_id and run['id'] != current_run for run in active):
            return {'action': 'yield_to_finalizer'}
        if not any(run['issue_id'] in member_ids for run in active):
            return {'action': 'finalize_round_here', 'total': total, 'completed': total, 'remaining': 0}
    return {'action': 'finalize_round', 'issueIds': [round_id], 'total': total, 'completed': total, 'remaining': 0}


def check_screening_ready(scan):
    """禁止在初筛未完成或存在登记偏差时开启调查。兼容未写入该字段的历史轮次。"""
    daily_scan = queue.meta(scan, 'dailyScan')
    if daily_scan.get('screeningComplete') is False:
        raise Error('初筛未完成，保留现场，不能开启调查')
    counts = daily_scan.get('counts')
    if isinstance(counts, dict):
        for key in ('pendingScreening', 'pending_screening'):
            pending = counts.get(key)
            if isinstance(pending, int) and not isinstance(pending, bool) and pending > 0:
                raise Error(f'尚有 {pending} 条反馈待初筛，不能冻结清单或开启调查')
    if queue.meta(scan, 'dailyRound').get('registrationAttention'):
        raise Error('本轮登记存在待处理偏差（registrationAttention），保留现场，不能开启调查')


def lane_plan(scan, issues, active, *, round_id, current_issue, current_run, agent_id, handoff):
    """每个工位同一时间只持有一条候选；结论回读后释放，按清单顺序领下一条并给工位排一个后继。"""
    lanes = queue.round_lanes(scan, issues, agent_id)
    rows, pending = queue.round_candidates(scan, issues, agent_id)
    lane_ids = {lane['id'] for lane in lanes}
    if current_issue != round_id and current_issue not in lane_ids:
        raise Error('当前任务不是本轮调查工位或原扫描')
    if not pending:
        return finalize_plan(round_id, current_issue, current_run, active, lane_ids, len(rows))
    info = queue.meta(scan, 'dailyRound')
    if info.get('investigationComplete') is True or info.get('state') != 'investigating':
        raise Error('尚有未完成调查，不能进入汇总或修复')
    if queue.meta(scan, 'dailyBatch').get('bugIds'):
        raise Error('尚有未完成调查却已登记修复队列')
    if queue.meta(scan, 'dailyScan').get('coverageComplete') is not True:
        raise Error('三源覆盖未完成，保留现场，不能开启调查')
    check_screening_ready(scan)
    order = [row['metadata']['dailyInvestigation']['candidateId'] for row in pending]
    live = {}
    for lane in lanes:
        claim = queue.meta(lane, 'dailyLane').get('currentCandidateId')
        if claim in order:
            live[lane['id']] = claim
    if len(set(live.values())) != len(live):
        raise Error('两个工位领取了同一候选，须核对后恢复')
    recover_current = False
    if current_issue in live:
        if not handoff:
            lane = next(row for row in lanes if row['id'] == current_issue)
            settle = queue.meta(lane, 'dailyLane').get('failureHandoffCandidateId') == live[current_issue]
            return {'action': 'settle_failure' if settle else 'investigate_candidate', 'laneIssueId': current_issue, 'candidateId': live[current_issue],
                    'total': len(rows), 'completed': len(rows) - len(pending), 'remaining': len(pending)}
        if queue.meta(scan, 'dailyExecution').get('investigationFailurePolicy') == queue.FAILURE_POLICY:
            recover_current = True
        else:
            raise Error('当前工位所领候选尚无有效结论；先保存结论或失败现场，不领取下一条')
    unclaimed = [key for key in order if key not in live.values()]
    claims, launches, released = [], [], []
    for lane in lanes:
        running = any(run['issue_id'] == lane['id'] for run in active)
        if lane['id'] in live:
            if not running or (recover_current and lane['id'] == current_issue):
                launches.append(lane['id'])
            continue
        # 执行中的其它工位结论回读后会自己领下一条，这里只为调用者和空闲工位领取。
        if running and lane['id'] != current_issue:
            continue
        if unclaimed:
            claims.append({'laneId': lane['id'], 'candidateId': unclaimed.pop(0)})
            launches.append(lane['id'])
        elif queue.meta(lane, 'dailyLane').get('state') != 'done':
            released.append(lane['id'])
    return {'action': 'recover_lane' if recover_current else 'dispatch', 'claims': claims, 'issueIds': launches, 'released': released,
            'total': len(rows), 'completed': len(rows) - len(pending), 'remaining': len(pending)}


def issue_plan(scan, issues, active, *, round_id, current_issue, current_run, agent_id, project_id, workspace_id):
    """旧协议轮次（逐条调查任务）：补足最多两条在途调查，不再要求其它轮次已结束。"""
    rows, pending = queue.round_candidates(scan, issues, agent_id)
    members = {row['id']: row for row in rows}
    for row in rows:
        if row.get('project_id') != project_id or row.get('workspace_id') != workspace_id:
            raise Error('本轮调查跨越项目或工作区')
    if current_issue != round_id and current_issue not in members:
        raise Error('当前任务不是本轮调查或原扫描')
    if not pending:
        return finalize_plan(round_id, current_issue, current_run, active, set(members), len(rows))
    info = queue.meta(scan, 'dailyRound')
    if info.get('investigationComplete') is True or info.get('state') != 'investigating':
        raise Error('尚有未完成调查，不能进入汇总或修复')
    if queue.meta(scan, 'dailyBatch').get('bugIds'):
        raise Error('尚有未完成调查却已登记修复队列')
    if queue.meta(scan, 'dailyScan').get('coverageComplete') is not True:
        raise Error('三源覆盖未完成，保留现场，不能开启调查')
    check_screening_ready(scan)
    occupied = {row['id'] for row in pending} & {run['issue_id'] for run in active}
    if len(occupied) > 2:
        raise Error('待完成调查已超过两个名额')
    selected = [row['id'] for row in sorted(pending, key=queue.order) if row['id'] not in occupied][:2 - len(occupied)]
    return {'action': 'dispatch', 'issueIds': selected, 'total': len(rows),
            'completed': len(rows) - len(pending), 'remaining': len(pending)}


def plan(snapshot, *, round_id, current_issue, current_run, agent_id, project_id,
         workspace_id, runtime_id, revision, handoff=False, recovering=False, repairing=False):
    agent, issues, runs = snapshot['agent'], snapshot['issues'], snapshot['runs']
    if (agent.get('id') != agent_id or agent.get('workspace_id') != workspace_id
            or agent.get('runtime_id') != runtime_id or agent.get('max_concurrent_tasks') not in queue.ALLOWED_CONCURRENCY):
        raise Error('Agent 身份、Runtime 或并发现场不符')
    by_id = {row['id']: row for row in issues}
    if len(by_id) != len(issues) or round_id not in by_id or current_issue not in by_id:
        raise Error('项目分页或当前任务不完整')
    scan = by_id[round_id]
    execution(scan, revision, runtime_id)
    for row in (scan, by_id[current_issue]):
        if row.get('project_id') != project_id or row.get('workspace_id') != workspace_id:
            raise Error('当前任务或扫描不属于指定项目与工作区')
    if scan.get('assignee_id') != agent_id or scan.get('status') in queue.STOPPED:
        raise Error('扫描归属不符或已结束，不能重新启动')
    active = [run for run in runs if run.get('status') in queue.IN_FLIGHT]
    own = [run for run in active if run.get('id') == current_run]
    batch_issues = [round_id, *(queue.meta(scan, 'dailyBatch').get('bugIds') or [])]
    finished_mismatch = current_run is not None and any(
        run.get('id') == current_run and (
            run.get('issue_id') != current_issue or run.get('agent_id') != agent_id
            or run.get('runtime_id') != runtime_id or run.get('workspace_id') != workspace_id)
        for run in runs)
    repair_reentry = (repairing and (current_run is None or not own)
                      and not finished_mismatch and current_issue in batch_issues)
    expected_assignees = (None, agent_id) if repair_reentry else (agent_id,)
    if by_id[current_issue].get('assignee_id') not in expected_assignees:
        raise Error('当前任务归属已改变')
    if recovering:
        if (not queue.lane_store(scan) or current_issue == round_id or current_run is not None
                or queue.meta(by_id[current_issue], 'dailyLane').get('roundId') != round_id
                or any(run.get('issue_id') == current_issue for run in active)
                or queue.meta(scan, 'dailyExecution').get('investigationFailurePolicy') != queue.FAILURE_POLICY):
            raise Error('恢复只适用于已启用异常接续、且没有活动运行的本轮工位')
    elif not repair_reentry and (
            len(own) != 1 or own[0].get('issue_id') != current_issue
            or own[0].get('agent_id') != agent_id or own[0].get('runtime_id') != runtime_id
            or own[0].get('workspace_id') != workspace_id or own[0].get('status') != 'running'):
        raise Error('调用者没有对应的真实执行中 run')
    if repairing:
        batch = queue.meta(scan, 'dailyBatch')
        if current_issue not in [round_id, *(batch.get('bugIds') or [])]:
            raise Error('当前任务不属于本轮修复队列')
        # 只豁免已越过且有结算记录的返工；未来未交付项的异常运行仍须挡住重复派发。
        bug_ids = set()
        for row in issues:
            bug = queue.meta(row, 'dailyBug')
            if not bug:
                continue
            owner = queue.meta(by_id.get(bug.get('batchId')) or {}, 'dailyBatch')
            settled = row['id'] in (
                (owner.get('deliveredBugIds') or [])
                + (owner.get('blockedBugIds') or [])
                + (owner.get('closedNoFixBugIds') or [])
            )
            passed = (owner.get('state') in queue.FINISHED_BATCHES
                      or type(bug.get('index')) is int and type(owner.get('index')) is int
                      and bug['index'] < owner['index'])
            if not (settled and passed):
                bug_ids.add(row['id'])
        check_runs(active, bug_ids | {round_id}, agent_id, runtime_id, workspace_id)
        if any(run['issue_id'] in bug_ids and run['id'] != current_run for run in active):
            return {'action': 'wait', 'reason': '已有修复运行，不能重叠派发'}
        return queue.next_action(issues, runs, project_id=project_id, agent_id=agent_id,
                                 current_issue_id=current_issue, round_id=round_id)
    if queue.meta(scan, 'dailyRound').get('registrationComplete') is not True:
        if current_issue != round_id:
            raise Error('清单未完整登记，不能开启调查')
        return {'action': 'register_round'}
    scope = dict(round_id=round_id, current_issue=current_issue, current_run=current_run, agent_id=agent_id)
    if queue.lane_store(scan):
        lane_ids = {lane['id'] for lane in queue.round_lanes(scan, issues, agent_id)}
        check_runs(active, lane_ids | {round_id}, agent_id, runtime_id, workspace_id)
        return lane_plan(scan, issues, active, handoff=handoff, **scope)
    rows, _ = queue.round_candidates(scan, issues, agent_id)
    check_runs(active, {row['id'] for row in rows} | {round_id}, agent_id, runtime_id, workspace_id)
    return issue_plan(scan, issues, active, project_id=project_id, workspace_id=workspace_id, **scope)


@contextlib.contextmanager
def locked(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        deadline = time.monotonic() + 20
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise Error('调度锁等待超时；保留现场后重试同一接续动作')
                time.sleep(0.1)
        yield
    finally:
        os.close(fd)


class Journal:
    def __init__(self, path):
        self.path = path
        self.data = json.loads(path.read_text()) if path.exists() else {}

    def save(self):
        temp = self.path.with_suffix('.tmp')
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump(self.data, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, self.path)


class Native:
    def __init__(self, cli, project_id, agent_id):
        self.cli, self.project_id, self.agent_id = cli, project_id, agent_id

    def call(self, args, content=None):
        try:
            result = subprocess.run(self.cli + args + ['--output', 'json'], check=True,
                                    capture_output=True, text=True, input=content, timeout=30)
            return json.loads(result.stdout)
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
            raise Error('Multica 操作未确认；只回读现场，不盲目重复写入') from error

    def issue(self, issue_id):
        return self.call(['issue', 'get', issue_id])

    def history(self, issue_id):
        result = self.call(['issue', 'runs', issue_id])
        if not isinstance(result, list):
            raise Error('运行历史响应不完整')
        return result

    def timeline(self, issue_id):
        result = self.call(['issue', 'timeline', issue_id])
        if not isinstance(result, list):
            raise Error('任务时间线响应不完整')
        return result

    def snapshot(self, round_id=None):
        project = self.call(['project', 'get', self.project_id])
        if project.get('id') != self.project_id:
            raise Error('项目身份不符')
        agent = self.call(['agent', 'get', self.agent_id])
        issues, offset, total = [], 0, None
        while True:
            page = self.call(['issue', 'list', '--project', self.project_id, '--limit', '100',
                              '--offset', str(offset), '--sort', 'created_at', '--direction', 'asc'])
            rows = page.get('issues')
            if (not isinstance(rows, list) or type(page.get('has_more')) is not bool
                    or type(page.get('total')) is not int or page.get('offset') != offset):
                raise Error('项目分页响应不完整')
            total = page['total'] if total is None else total
            if page['total'] != total:
                raise Error('读取期间任务数量变化，请重新读取')
            issues.extend(rows)
            if not page['has_more']:
                break
            if not rows:
                raise Error('任务分页未推进')
            offset += len(rows)
        if len(issues) != total:
            raise Error('任务分页总数不闭合')
        queue.attach_comments(issues, lambda issue_id: self.call(['issue', 'comment', 'list', issue_id,
                                                                    '--full', '--compact']), round_id=round_id)
        runs = self.call(['agent', 'tasks', self.agent_id])
        if not isinstance(runs, list):
            raise Error('Agent 运行响应不完整')
        return {'agent': agent, 'issues': issues, 'runs': runs}

    def metadata(self, issue_id, key, value):
        try:
            self.call(['issue', 'metadata', 'set', issue_id, '--key', key,
                       '--value', json.dumps(value, ensure_ascii=False, separators=(',', ':'))])
        except Error:
            pass
        if queue.meta(self.issue(issue_id), key) != value:
            raise Error('metadata 写后回读不一致，保留现场')

    def save_skip(self, issue_id, item, *, allow_write, before_write):
        """未知评论写入结果只回读；同一候选的跳过记录不得重复发送。"""
        def read():
            comments = self.call(['issue', 'comment', 'list', issue_id, '--full', '--compact'])
            records = queue.comment_records({'id': issue_id, '_comments': comments}, queue.RECORD_MARKER, self.agent_id)
            return any(value == item for _, value in records)
        if read():
            return
        if allow_write:
            before_write()
            content = (f"<!-- {queue.RECORD_MARKER} round={item['roundId']} candidate={item['candidateId']} -->\n"
                       '有限重试仍未形成调查结论，本轮跳过；过程保留，不计确认或排除。\n\n```json\n'
                       + json.dumps(item, ensure_ascii=False) + '\n```')
            try:
                self.call(['issue', 'comment', 'add', issue_id, '--content-stdin'], content)
            except Error:
                pass
        if not read():
            raise Error('失败跳过记录未回读，保留写入 intent；不得重复评论或释放工位')

    def assign_without_start(self, issue_id):
        try:
            self.call(['issue', 'assign', issue_id, '--to-id', self.agent_id, '--no-start'])
        except Error:
            pass
        if self.issue(issue_id).get('assignee_id') != self.agent_id:
            raise Error('调查归属未确认，不能启动')

    def rerun(self, issue_id):
        self.call(['issue', 'rerun', issue_id])

    def status(self, issue_id, value):
        try:
            self.call(['issue', 'status', issue_id, value, '--no-start'])
        except Error:
            pass
        if self.issue(issue_id).get('status') != value:
            raise Error('任务状态写后回读不一致，保留现场')


def agent_closed_done(native, issue_id, agent_id):
    """仅当时间线最新状态变更为本 Agent 自身置为 done 时才允许自动恢复；真人或未知关闭保持停止。"""
    try:
        events = native.timeline(issue_id)
    except Error:
        return False
    changes = [event for event in events
               if isinstance(event, dict) and event.get('action') == 'status_changed'
               and isinstance(event.get('details'), dict)]
    if not changes:
        return False
    latest = sorted(changes, key=lambda event: event.get('created_at') or '')[-1]
    return (latest.get('details', {}).get('to') == 'done'
            and latest.get('actor_type') == 'agent'
            and latest.get('actor_id') == agent_id)


def recoverable_lane_done(row, agent_id):
    lane = queue.meta(row, 'dailyLane')
    return (row.get('status') == 'done'
            and row.get('assignee_id') in (None, agent_id)
            and lane.get('mode') == 'investigate_lane'
            and lane.get('state') != 'done')


def recoverable_round_done(row, agent_id):
    info = queue.meta(row, 'dailyRound')
    batch = queue.meta(row, 'dailyBatch')
    return (row.get('status') == 'done'
            and row.get('assignee_id') in (None, agent_id)
            and bool(info) and info.get('state') != 'completed'
            and batch.get('state') not in ('paused', 'cancelled'))


def refresh_issue_in_snapshot(snapshot, issue_id, fresh):
    for index, row in enumerate(snapshot['issues']):
        if row['id'] == issue_id:
            if '_comments' in row and '_comments' not in fresh:
                fresh = {**fresh, '_comments': row['_comments']}
            snapshot['issues'][index] = fresh
            return fresh
    return fresh


def sync_execution_runtime(native, snapshot, round_id, agent_id, runtime_id):
    """Agent 切换在线 Runtime（如 Pi -> Codex）后，若本轮无旧 Runtime 在途运行，自动将 dailyExecution.runtimeId 同步到当前在线 Runtime 并留审计。"""
    agent = snapshot.get('agent') or {}
    if agent.get('id') != agent_id or agent.get('runtime_id') != runtime_id:
        return
    scan = next((row for row in snapshot.get('issues') or [] if row['id'] == round_id), None)
    if not scan or scan.get('assignee_id') != agent_id or scan.get('status') in queue.STOPPED:
        return
    exec_meta = queue.meta(scan, 'dailyExecution')
    old_runtime = exec_meta.get('runtimeId')
    if not queue.text(old_runtime) or old_runtime == runtime_id:
        return
    if exec_meta.get('policy') not in (LANE_POLICY, ISSUE_POLICY):
        return
    # 若本轮相关任务仍有旧 Runtime 的在途运行，绝不抢占或改写 runtimeId。
    round_issue_ids = {round_id}
    round_issue_ids.update(queue.meta(scan, 'dailyRound').get('laneIssueIds') or [])
    round_issue_ids.update(queue.meta(scan, 'dailyBatch').get('bugIds') or [])
    for run in snapshot.get('runs') or []:
        if (run.get('issue_id') in round_issue_ids and run.get('status') in queue.IN_FLIGHT
                and run.get('runtime_id') == old_runtime):
            return
    prev = list(dict.fromkeys([*(exec_meta.get('previousRuntimeIds') or []), old_runtime]))
    updated = {**exec_meta, 'runtimeId': runtime_id, 'previousRuntimeIds': prev}
    native.metadata(round_id, 'dailyExecution', updated)
    refresh_issue_in_snapshot(snapshot, round_id, native.issue(round_id))


def reopen_round_if_agent_done(native, snapshot, round_id, agent_id):
    scan = next((row for row in snapshot['issues'] if row['id'] == round_id), None)
    if scan and recoverable_round_done(scan, agent_id) and agent_closed_done(native, scan['id'], agent_id):
        native.status(scan['id'], 'in_progress')
        refresh_issue_in_snapshot(snapshot, scan['id'], native.issue(scan['id']))


def reopen_verified_bug_if_agent_done(native, snapshot, scan, agent_id):
    batch = queue.meta(scan, 'dailyBatch')
    current_id = batch.get('currentIssueId')
    if not current_id or batch.get('state') in ('paused', 'cancelled'):
        return
    current = next((row for row in snapshot['issues'] if row['id'] == current_id), None)
    if (not current or current.get('status') != 'done'
            or current.get('assignee_id') not in (None, agent_id)):
        return
    if queue.verified_delivery(batch, current):
        target_status = 'in_review'
    elif queue.verified_block(batch, current):
        target_status = 'blocked'
    else:
        return
    if agent_closed_done(native, current['id'], agent_id):
        native.status(current['id'], target_status)
        refresh_issue_in_snapshot(snapshot, current['id'], native.issue(current['id']))


def launch(native, journal, issue_id, agent_id, runtime_id, *, successor=False, key=None):
    """保存启动前 run 集合；超时后只认实际新 run，未知结果不能重复启动。
    工位每领一条候选用独立 journal 键，后继排在执行中的同一工位之后。"""
    key = key or issue_id
    history = native.history(issue_id)
    active = [run for run in history if run.get('status') in queue.IN_FLIGHT]
    if any(run.get('agent_id') != agent_id or run.get('runtime_id') != runtime_id for run in active):
        raise Error('目标任务存在其它执行者或 Runtime 的运行')
    future = [run for run in active if run.get('status') in {'queued', 'dispatched'}]
    if len(active) > 1 and not (successor and len(active) == 2 and len(future) == 1):
        raise Error('目标任务已有多个活动运行')
    intent = journal.data.get(key)
    if intent:
        found = [run for run in history if run['id'] not in intent['beforeRunIds']]
        if (len(found) == 1 and found[0].get('agent_id') == agent_id
                and found[0].get('runtime_id') == runtime_id):
            journal.data[key] = {**intent, 'runId': found[0]['id']}
            journal.save()
            if found[0].get('status') not in queue.IN_FLIGHT:
                raise Error('既有运行已结束但调查或汇总未完成，保留报告与失败现场')
            return {'issueId': issue_id, 'runId': found[0]['id'], 'status': found[0]['status'], 'reused': True}
        if len(found) > 1:
            raise Error('启动 intent 对应多个运行，须核对后恢复')
        raise Error('已有启动 intent 尚无可确认的新运行，不能重复启动')
    reusable = future if successor else active
    if reusable:
        return {'issueId': issue_id, 'runId': reusable[0]['id'], 'status': reusable[0]['status'], 'reused': True}
    row = native.issue(issue_id)
    if ((recoverable_lane_done(row, agent_id) or recoverable_round_done(row, agent_id))
            and agent_closed_done(native, issue_id, agent_id)):
        native.status(issue_id, 'in_progress')
        row = native.issue(issue_id)
    if row.get('status') in queue.STOPPED or row.get('assignee_id') not in (None, agent_id):
        raise Error('目标已关闭或转交，不能启动')
    if row.get('assignee_id') is None:
        native.assign_without_start(issue_id)
    # 原生 rerun 保留执行中的 run，后继受服务端同 issue 串行约束。
    intent = {'beforeRunIds': [run['id'] for run in native.history(issue_id)]}
    journal.data[key] = intent
    journal.save()
    try:
        native.rerun(issue_id)
    except Error:
        pass
    history = native.history(issue_id)
    found = [run for run in history if run['id'] not in intent['beforeRunIds']]
    if len(found) != 1 or found[0].get('agent_id') != agent_id or found[0].get('runtime_id') != runtime_id:
        raise Error('启动结果未确认；保留 intent，不自动重发')
    journal.data[key] = {**intent, 'runId': found[0]['id']}
    journal.save()
    if found[0].get('status') not in queue.IN_FLIGHT:
        raise Error('新运行已结束但调查或汇总未完成，须核对真实结论')
    return {'issueId': issue_id, 'runId': found[0]['id'], 'status': found[0]['status'], 'reused': False}


def lane_launch(native, journal, row, candidate, item, scope, *, failing=False, recovering=False, now=None):
    """一条候选最多首次 + 两次重试。每次 intent 独立保存；未知启动结果不能消耗重试或跳过。"""
    base = f"{row['id']}:{candidate}"
    history = native.history(row['id'])
    attempts = []
    for index in range(queue.RETRY_LIMIT + 1):
        key = base if index == 0 else f'{base}:retry:{index}'
        intent = journal.data.get(key)
        if not intent:
            return launch(native, journal, row['id'], scope['agent_id'], scope['runtime_id'],
                          successor=row['id'] == scope['current_issue'], key=key)
        if intent.get('runId'):
            found = [run for run in history if run['id'] == intent['runId']]
        else:
            found = [run for run in history if run['id'] not in intent['beforeRunIds']]
        if (len(found) != 1 or found[0].get('agent_id') != scope['agent_id']
                or found[0].get('runtime_id') != scope['runtime_id']
                or found[0].get('workspace_id') != scope['workspace_id']):
            raise Error('候选启动 intent 未唯一确认，不能重试或跳过')
        run = found[0]
        if not intent.get('runId'):
            journal.data[key] = {**intent, 'runId': run['id']}
            journal.save()
        attempts.append(run['id'])
        if run['status'] in queue.IN_FLIGHT:
            if not (failing and run['id'] == scope['current_run'] and run['status'] == 'running'):
                return {'issueId': row['id'], 'runId': run['id'], 'status': run['status'], 'reused': True}
            failure = item.get('executionFailure') or {}
            if (not isinstance(failure, dict) or not queue.text(failure.get('kind'))
                    or not queue.text(failure.get('error') or failure.get('reason'))
                    or not queue.text(item.get('nextAction'))):
                raise Error('当前调查未完成；先保存具体 executionFailure 和 nextAction，再交接有限重试')
        elif run['status'] not in {'completed', 'failed'}:
            raise Error('运行取消或状态未知，保留人工决定，不能自动重试或跳过')
    # 只把可审计的失败调度记为跳过，原有报告/执行记录仍然保留，绝不伪造 Bug 结论。
    if recovering:
        # 真人 CLI 不能伪装 Agent 评论：仅排一次留档交接运行，不再重试调查。
        lane = queue.meta(native.issue(row['id']), 'dailyLane')
        native.metadata(row['id'], 'dailyLane', {**lane, 'failureHandoffCandidateId': candidate})
        return launch(native, journal, row['id'], scope['agent_id'], scope['runtime_id'], key=base + ':settle')
    key = base + ':skip'
    intent = journal.data.get(key)
    if intent is None:
        failure = item.get('executionFailure') or {}
        reason = failure.get('error') or failure.get('reason') or '运行结束但未形成有效调查结论，有限重试已耗尽'
        resume = item.get('nextAction') or '核对留存运行中的失败位置，恢复依赖后在原候选继续验证'
        skipped = {**item, 'state': 'skipped_failure', 'laneIssueId': row['id'], 'nextAction': resume,
                   'failureSkip': {'retryLimit': queue.RETRY_LIMIT, 'runIds': attempts, 'reason': reason,
                                   'resumeCondition': resume,
                                   'skippedAt': (now or dt.datetime.now(dt.timezone.utc)).isoformat()}}
        intent = {'item': skipped}
        journal.data[key] = intent
        journal.save()
    def before_write():
        intent['sendAttempted'] = True
        journal.save()
    native.save_skip(row['id'], intent['item'], allow_write=intent.get('sendAttempted') is not True,
                     before_write=before_write)
    return {'issueId': row['id'], 'candidateId': candidate, 'skipped': True, 'runIds': attempts}


def advance(native, journal, scope, now=None, *, recovering=False):
    snapshot = native.snapshot(round_id=scope['round_id'])
    reopen_round_if_agent_done(native, snapshot, scope['round_id'], scope['agent_id'])
    sync_execution_runtime(native, snapshot, scope['round_id'], scope['agent_id'], scope['runtime_id'])
    result = plan(snapshot, handoff=True, recovering=recovering, **scope)
    if result['action'] in ('register_round', 'yield_to_finalizer'):
        return result
    round_id = scope['round_id']
    if result['action'] == 'finalize_round_here':
        native.metadata(round_id, 'dailyDispatch', {
            'schemaVersion': 1, 'phase': 'finalizing', 'finalizerRunId': scope['current_run']})
        scan = next(row for row in snapshot['issues'] if row['id'] == round_id)
        if queue.lane_store(scan):
            # 全部工位已退出，此时收尾工位卡不会打断任何运行：标记 done 并把任务置为完成。
            for lane in queue.round_lanes(scan, snapshot['issues'], scope['agent_id']):
                value = {**queue.meta(lane, 'dailyLane'), 'state': 'done', 'currentCandidateId': None}
                if queue.meta(lane, 'dailyLane') != value:
                    native.metadata(lane['id'], 'dailyLane', value)
                if lane.get('status') != 'done':
                    native.status(lane['id'], 'done')
    by_id = {row['id']: row for row in snapshot['issues']}
    receipts, errors, claimed, skipped = [], [], {}, []
    stamp = (now or dt.datetime.now(dt.timezone.utc)).isoformat()
    for claim in result.get('claims', []):
        try:
            lane = queue.meta(native.issue(claim['laneId']), 'dailyLane')
            native.metadata(claim['laneId'], 'dailyLane', {**lane, 'state': 'investigating',
                                                           'currentCandidateId': claim['candidateId'],
                                                           'claimedAt': stamp, 'failureHandoffCandidateId': None})
            claimed[claim['laneId']] = claim['candidateId']
        except Error as error:
            errors.append({'issueId': claim['laneId'], 'reason': str(error)})
    for lane_id in result.get('released', []):
        try:
            lane = queue.meta(native.issue(lane_id), 'dailyLane')
            native.metadata(lane_id, 'dailyLane', {**lane, 'state': 'done', 'currentCandidateId': None})
        except Error as error:
            errors.append({'issueId': lane_id, 'reason': str(error)})
    for issue_id in result.get('issueIds', []):
        if any(error['issueId'] == issue_id for error in errors):
            continue
        try:
            row = by_id[issue_id]
            if result['action'] in {'dispatch', 'recover_lane'} and queue.meta(row, 'dailyLane'):
                candidate = claimed.get(issue_id) or queue.meta(row, 'dailyLane').get('currentCandidateId')
                if queue.meta(by_id[round_id], 'dailyExecution').get('investigationFailurePolicy') == queue.FAILURE_POLICY:
                    rows, _ = queue.round_candidates(by_id[round_id], snapshot['issues'], scope['agent_id'])
                    item = next(queue.meta(value, 'dailyInvestigation') for value in rows
                                if queue.meta(value, 'dailyInvestigation')['candidateId'] == candidate)
                    receipt = lane_launch(native, journal, row, candidate, item, scope,
                                          failing=result['action'] == 'recover_lane' and issue_id == scope['current_issue'],
                                          recovering=recovering, now=now)
                    if receipt.get('skipped'):
                        skipped.append(receipt)
                    else:
                        receipts.append(receipt)
                else:
                    receipts.append(launch(native, journal, issue_id, scope['agent_id'], scope['runtime_id'],
                                           successor=issue_id == scope['current_issue'], key=f'{issue_id}:{candidate}'))
                continue
            if result['action'] == 'dispatch':
                # 旧协议逐条调查任务：启动前按最新回读确认仍未完成。
                fresh = native.issue(issue_id)
                refreshed = [fresh if r['id'] == issue_id else r for r in snapshot['issues']]
                _, still_pending = queue.round_candidates(by_id[round_id], refreshed, scope['agent_id'])
                if issue_id not in {r['id'] for r in still_pending}:
                    continue
                if issue_id not in journal.data:
                    item = queue.meta(fresh, 'dailyInvestigation')
                    native.metadata(issue_id, 'dailyInvestigation', {**item, 'state': 'investigating'})
            finalize = result['action'] == 'finalize_round'
            # 每个请求汇总的调查运行各用一条 intent；已有排队后继时直接复用，不重复排队。
            receipts.append(launch(native, journal, issue_id, scope['agent_id'], scope['runtime_id'], successor=finalize,
                                   key=f"{issue_id}:finalize:{scope['current_run']}" if finalize else None))
        except Error as error:
            errors.append({'issueId': issue_id, 'reason': str(error)})
    if skipped:
        # 最多两个工位各跳过当前一条；重新按最新评论规划，让空位立即领取下一条或交回汇总。
        following = advance(native, journal, scope, now, recovering=recovering)
        return {**following, 'action': 'attention' if errors else following['action'],
                'receipts': receipts + following.get('receipts', []),
                'errors': errors + following.get('errors', []),
                'skipped': skipped + following.get('skipped', [])}
    if result['action'] == 'recover_lane' and not errors:
        result['action'] = 'dispatch'
    # 调查运行不写这个共享字段；每次按完整事实重算，避免并发计数丢失。
    if result['action'] == 'dispatch':
        native.metadata(round_id, 'dailyDispatch', {
            'schemaVersion': 1, 'phase': 'investigating', 'total': result['total'],
            'completed': result['completed'], 'remaining': result['remaining']})
    if errors:
        result['action'] = 'attention'
    return {**result, 'receipts': receipts, 'errors': errors}


def repair_launch(native, journal, scan_id, target, scope, *, successor=False):
    """修复项未达完整交付且非真实受阻时，支持有界自动续跑（首次 + 最多 REPAIR_CONTINUATION_LIMIT 次）。
    每次续跑使用独立 journal 键；未知启动结果或人工取消不消耗续跑额度、不盲目重发。"""
    base = f'{scan_id}:repair:{target}'
    history = native.history(target)
    attempts = []
    for index in range(queue.REPAIR_CONTINUATION_LIMIT + 1):
        key = base if index == 0 else f'{base}:continue:{index}'
        intent = journal.data.get(key)
        if not intent:
            receipt = launch(native, journal, target, scope['agent_id'], scope['runtime_id'],
                             successor=successor, key=key)
            return {**receipt, 'continuation': index, 'limit': queue.REPAIR_CONTINUATION_LIMIT}
        if intent.get('runId'):
            found = [run for run in history if run['id'] == intent['runId']]
        else:
            found = [run for run in history if run['id'] not in intent['beforeRunIds']]
        if (len(found) != 1 or found[0].get('agent_id') != scope['agent_id']
                or found[0].get('runtime_id') != scope['runtime_id']
                or found[0].get('workspace_id') != scope['workspace_id']):
            raise Error('修复启动 intent 未唯一确认，不能自动续跑')
        run = found[0]
        if not intent.get('runId'):
            journal.data[key] = {**intent, 'runId': run['id']}
            journal.save()
        attempts.append(run['id'])
        if run['status'] in queue.IN_FLIGHT:
            if not (successor and run['id'] == scope['current_run'] and run['status'] == 'running'):
                return {'issueId': target, 'runId': run['id'], 'status': run['status'],
                        'reused': True, 'continuation': index, 'limit': queue.REPAIR_CONTINUATION_LIMIT}
        elif run['status'] not in {'completed', 'failed'}:
            raise Error('修复运行取消或状态未知，保留人工决定，不能自动续跑')
    return {'exhausted': True, 'issueId': target, 'runIds': attempts, 'limit': queue.REPAIR_CONTINUATION_LIMIT}


def repair_advance(native, journal, scope, *, continue_repair=False):
    """修复串行接续由代码持久化：交付、无需改码结案或受阻通知齐全即越过；未收口且显式请求续跑时有界排入后继。"""
    snapshot = native.snapshot(round_id=scope['round_id'])
    reopen_round_if_agent_done(native, snapshot, scope['round_id'], scope['agent_id'])
    sync_execution_runtime(native, snapshot, scope['round_id'], scope['agent_id'], scope['runtime_id'])
    scan = next((row for row in snapshot['issues'] if row['id'] == scope['round_id']), None)
    if scan:
        reopen_verified_bug_if_agent_done(native, snapshot, scan, scope['agent_id'])
    step = plan(snapshot, repairing=True, **scope)
    scan = next(row for row in snapshot['issues'] if row['id'] == scope['round_id'])
    batch = queue.meta(scan, 'dailyBatch')
    ids = batch.get('bugIds') or []
    for _ in range(len(ids) + 1):
        if step['action'] in {'advance_after_block', 'advance_after_delivery', 'advance_after_no_fix',
                              'resume_repair', 'complete_round'}:
            # 各次写入共用同一守卫，收尾同样不得覆盖真人取消或转交。
            fresh = native.issue(scan['id'])
            if (queue.meta(fresh, 'dailyBatch') != batch or fresh.get('status') in queue.STOPPED
                    or fresh.get('assignee_id') != scope['agent_id']):
                raise Error('父队列已变化、关闭或转交，停止接续')
        if step['action'] in {'advance_after_block', 'advance_after_delivery', 'advance_after_no_fix'}:
            current = native.issue(step['issueId'])
            action = step['action']
            verifier = {
                'advance_after_block': queue.verified_block,
                'advance_after_delivery': queue.verified_delivery,
                'advance_after_no_fix': queue.verified_no_fix_close,
            }[action]
            if current.get('status') in queue.STOPPED or not verifier(batch, current):
                raise Error('当前项回执已变化，停止接续并重新规划')
            field = {
                'advance_after_block': 'blockedBugIds',
                'advance_after_delivery': 'deliveredBugIds',
                'advance_after_no_fix': 'closedNoFixBugIds',
            }[action]
            settled = step['issueId']
            updated = {
                **batch,
                'deliveredBugIds': list(batch.get('deliveredBugIds') or []),
                field: list(dict.fromkeys([*(batch.get(field) or []), settled])),
            }
            for other in ('deliveredBugIds', 'blockedBugIds', 'closedNoFixBugIds'):
                if other != field and other in updated:
                    updated[other] = [key for key in (updated.get(other) or []) if key != settled]
            if step['nextIssueId']:
                updated.update(index=batch['index'] + 1, currentIssueId=step['nextIssueId'], state='running')
            else:
                if updated.get('blockedBugIds'):
                    outcome = 'finished_with_blocked'
                elif updated.get('closedNoFixBugIds') and not updated.get('deliveredBugIds'):
                    outcome = 'finished_no_fix_needed'
                else:
                    outcome = 'engineering_delivery_completed'
                updated.update(state='completed', currentIssueId=None, outcome=outcome)
            scan['metadata']['dailyBatch'] = updated
            # 先在候选快照核验整队回执，再发布 completed，失败时线上仍保留原游标。
            following = queue.next_action(snapshot['issues'], snapshot['runs'], project_id=scope['project_id'],
                                          agent_id=scope['agent_id'], current_issue_id=scope['current_issue'],
                                          round_id=scope['round_id'])
            native.metadata(scan['id'], 'dailyBatch', updated)
            batch, step = updated, following
            continue
        if step['action'] == 'resume_repair':
            target = step['issueId']
            target_running = any(run.get('issue_id') == target and run.get('status') in queue.IN_FLIGHT
                                 for run in snapshot['runs'])
            if target == scope['current_issue'] and target_running:
                if not continue_repair:
                    return step
                current_row = native.issue(target)
                if current_row.get('status') in (queue.STOPPED | {'blocked', 'in_review'}):
                    return {'action': 'attention', 'issueId': target,
                            'reason': '当前修复任务已处于结束或待审状态，不能排入未收口自动续跑'}
                receipt = repair_launch(native, journal, scan['id'], target, scope, successor=True)
                if receipt.get('exhausted'):
                    return {'action': 'attention', 'issueId': target, 'runIds': receipt['runIds'],
                            'reason': f"当前修复项已达自动续跑上限（{receipt['limit']} 次），仍未形成完整交付或受阻回执；保留现场待人工核对"}
                return {'action': 'continue_repair', 'issueId': target, 'receipts': [receipt],
                        'continuation': receipt['continuation'], 'limit': receipt['limit']}
            receipt = repair_launch(native, journal, scan['id'], target, scope, successor=False)
            if receipt.get('exhausted'):
                return {'action': 'attention', 'issueId': target, 'runIds': receipt['runIds'],
                        'reason': f"当前修复项已达自动续跑上限（{receipt['limit']} 次），仍未形成完整交付或受阻回执；保留现场待人工核对"}
            return {'action': 'dispatch_repair', 'issueId': target, 'receipts': [receipt]}
        if step['action'] == 'complete_round':
            native.status(scan['id'], 'in_review')
            native.metadata(scan['id'], 'dailyRound', {**queue.meta(scan, 'dailyRound'), 'state': 'completed'})
        return step
    raise Error('修复队列接续超过固定清单长度')


def repair_register(native, journal, scope, bug_map):
    """原子登记本轮固定修复队列：由代码强制写入 dailyBug.investigationIssueId、预校验 round_bugs、
    持久化父批次并启动首项，消除手工拼接 JSON 写错候选身份的风险。"""
    if not isinstance(bug_map, list) or not bug_map:
        raise Error('修复队列映射文件必须是非空 JSON 数组')
    normalized = []
    seen_candidates, seen_issues = set(), set()
    for entry in bug_map:
        if not isinstance(entry, dict):
            raise Error('修复队列映射项必须是 JSON 对象')
        raw_cid, raw_iid = entry.get('candidateId'), entry.get('issueId')
        if not queue.text(raw_cid) or not queue.text(raw_iid):
            raise Error('修复队列映射项必须包含非空 candidateId 与 issueId')
        cid, iid = raw_cid.strip(), raw_iid.strip()
        if cid in seen_candidates or iid in seen_issues:
            raise Error('修复队列映射存在重复 candidateId 或 issueId')
        seen_candidates.add(cid)
        seen_issues.add(iid)
        normalized.append((cid, iid))

    snapshot = native.snapshot(round_id=scope['round_id'])
    reopen_round_if_agent_done(native, snapshot, scope['round_id'], scope['agent_id'])
    sync_execution_runtime(native, snapshot, scope['round_id'], scope['agent_id'], scope['runtime_id'])
    agent, issues, runs = snapshot['agent'], snapshot['issues'], snapshot['runs']
    if (agent.get('id') != scope['agent_id'] or agent.get('workspace_id') != scope['workspace_id']
            or agent.get('runtime_id') != scope['runtime_id']
            or agent.get('max_concurrent_tasks') not in queue.ALLOWED_CONCURRENCY):
        raise Error('Agent 身份、Runtime 或并发现场不符')
    by_id = {row['id']: row for row in issues}
    round_id = scope['round_id']
    if len(by_id) != len(issues) or round_id not in by_id or scope['current_issue'] != round_id:
        raise Error('repair-register 必须在原扫描任务上执行且项目分页完整')
    scan = by_id[round_id]
    execution(scan, scope['revision'], scope['runtime_id'])
    if (scan.get('project_id') != scope['project_id'] or scan.get('workspace_id') != scope['workspace_id']
            or scan.get('assignee_id') != scope['agent_id'] or scan.get('status') in queue.STOPPED):
        raise Error('原扫描归属不符或已结束，不能登记修复队列')
    active = [run for run in runs if run.get('status') in queue.IN_FLIGHT]
    if scope['current_run'] is not None:
        own = [run for run in active if run.get('id') == scope['current_run']]
        if (len(own) != 1 or own[0].get('issue_id') != round_id
                or own[0].get('agent_id') != scope['agent_id']
                or own[0].get('runtime_id') != scope['runtime_id']
                or own[0].get('workspace_id') != scope['workspace_id']
                or own[0].get('status') != 'running'):
            raise Error('调用者没有对应的真实执行中 run')

    step = queue.next_action(issues, runs, project_id=scope['project_id'], agent_id=scope['agent_id'],
                             current_issue_id=round_id, round_id=round_id)
    if step['action'] == 'wait_repair_slot':
        return step
    if step['action'] != 'prepare_round_repair':
        raise Error(f"当前轮次不处于待登记修复状态：{step['action']}")

    members, pending = queue.round_candidates(scan, issues, scope['agent_id'])
    if pending:
        raise Error('尚有未完成调查，禁止登记修复队列')
    confirmed = [row for row in members if queue.meta(row, 'dailyInvestigation')['state'] in queue.FIXABLE]
    confirmed_by_candidate = {queue.meta(row, 'dailyInvestigation')['candidateId']: row for row in confirmed}
    if set(seen_candidates) != set(confirmed_by_candidate):
        raise Error('修复队列映射与本轮已确认可修候选集合不一致')

    bug_ids = [iid for _, iid in normalized]
    for cid, iid in normalized:
        bug = by_id.get(iid)
        if not bug or bug.get('parent_issue_id') != round_id:
            raise Error(f'修复子任务缺失或父任务不是原扫描：{iid}')
        if bug.get('project_id') != scope['project_id'] or bug.get('workspace_id') != scope['workspace_id']:
            raise Error(f'修复子任务不属于指定项目与工作区：{iid}')
        if bug.get('status') in queue.STOPPED or bug.get('assignee_id') not in (None, scope['agent_id']):
            raise Error(f'修复子任务已关闭或已转交：{iid}')

    # 先在内存快照校验完整登记结果（含 round_bugs 与游标不变量），再执行真实持久化。
    total = len(normalized)
    planned_bugs = {}
    for idx, (cid, iid) in enumerate(normalized, 1):
        inv_id = confirmed_by_candidate[cid]['id']
        planned_bugs[iid] = {
            'mode': 'bug',
            'batchId': round_id,
            'index': idx,
            'total': total,
            'candidateId': cid,
            'investigationIssueId': inv_id,
            'state': 'queued' if idx == 1 else 'ready',
            'deliveryVersion': 0,
            'reviewState': 'pending',
        }
    old_batch = queue.meta(scan, 'dailyBatch')
    updated_batch = {
        'mode': 'scan',
        'state': 'running',
        'bugIds': bug_ids,
        'index': 1,
        'total': total,
        'currentIssueId': bug_ids[0],
        'deliveryVersion': 0,
        'advancePolicy': 'after_verified_delivery',
        'deliveredBugIds': [],
        'completedDeliveries': [],
    }
    old_round = queue.meta(scan, 'dailyRound')
    updated_round = {k: v for k, v in old_round.items() if k != 'waitRepairSlot'}
    updated_round['state'] = 'repairing'

    sim_issues = []
    for row in issues:
        if row['id'] == round_id:
            sim_issues.append({**row, 'metadata': {**(row.get('metadata') or {}),
                                                   'dailyBatch': updated_batch, 'dailyRound': updated_round}})
        elif row['id'] in planned_bugs:
            sim_issues.append({**row, 'metadata': {**(row.get('metadata') or {}), 'dailyBug': planned_bugs[row['id']]}})
        else:
            sim_issues.append(row)
    verified_next = queue.next_action(sim_issues, runs, project_id=scope['project_id'], agent_id=scope['agent_id'],
                                      current_issue_id=round_id, round_id=round_id)
    if verified_next.get('action') != 'resume_repair' or verified_next.get('issueId') != bug_ids[0]:
        raise Error(f"登记预校验未通过，期望 resume_repair({bug_ids[0]})，实际 {verified_next}")

    fresh_scan = native.issue(round_id)
    if (queue.meta(fresh_scan, 'dailyBatch') != old_batch or fresh_scan.get('status') in queue.STOPPED
            or fresh_scan.get('assignee_id') != scope['agent_id']):
        raise Error('父扫描已变化、关闭或转交，停止登记修复队列')

    for _, iid in normalized:
        native.metadata(iid, 'dailyBug', planned_bugs[iid])
    native.metadata(round_id, 'dailyBatch', updated_batch)
    native.metadata(round_id, 'dailyRound', updated_round)
    native.metadata(round_id, 'dailyDispatch', {
        'schemaVersion': 1, 'phase': 'repairing', 'total': total, 'completed': 0, 'remaining': total})

    first_row = native.issue(bug_ids[0])
    if first_row.get('status') == 'backlog':
        native.status(bug_ids[0], 'todo')
    receipt = repair_launch(native, journal, round_id, bug_ids[0], scope, successor=False)
    if receipt.get('exhausted'):
        return {'action': 'attention', 'issueId': bug_ids[0], 'runIds': receipt['runIds'],
                'reason': f"首项修复已达自动续跑上限（{receipt['limit']} 次），保留现场待人工核对"}
    return {'action': 'dispatch_repair', 'roundId': round_id, 'bugIds': bug_ids,
            'issueId': bug_ids[0], 'receipts': [receipt]}


def release_repair(native, journal, *, agent_id, runtime_id, project_id):
    """一条修复队列结束后，唤起最早一条已完成调查、等待修复名额的轮次去登记修复。"""
    snapshot = native.snapshot()
    issues = snapshot['issues']
    for row in issues:
        if (row.get('project_id') == project_id
                and queue.meta(row, 'dailyExecution').get('policy') in (LANE_POLICY, ISSUE_POLICY)
                and row.get('assignee_id') == agent_id
                and recoverable_round_done(row, agent_id)
                and agent_closed_done(native, row['id'], agent_id)):
            native.status(row['id'], 'in_progress')
            refresh_issue_in_snapshot(snapshot, row['id'], native.issue(row['id']))
    waiting = sorted((row for row in issues if queue.meta(row, 'dailyExecution').get('policy') in (LANE_POLICY, ISSUE_POLICY)
                      and queue.meta(row, 'dailyRound').get('state') not in (None, 'completed')
                      and row.get('status') not in queue.STOPPED),
                     key=lambda row: row.get('created_at') or '')
    errors = []
    for scan in waiting:
        try:
            step = queue.next_action(issues, snapshot['runs'], project_id=project_id, agent_id=agent_id,
                                     current_issue_id=None, round_id=scan['id'])
        except Error as error:
            errors.append({'issueId': scan['id'], 'reason': str(error)})
            continue
        if step['action'] == 'wait_repair_slot':
            return {'action': 'wait', 'issueId': scan['id'], 'reason': step['reason'], 'errors': errors}
        if step['action'] == 'prepare_round_repair':
            receipt = launch(native, journal, scan['id'], agent_id, runtime_id, successor=True, key=f"{scan['id']}:repair")
            return {'action': 'released', 'issueId': scan['id'], 'receipts': [receipt], 'errors': errors}
    if errors:
        return {'action': 'attention', 'errors': errors}
    return {'action': 'idle', 'reason': '没有等待修复名额的轮次'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan', 'advance', 'recover', 'release-repair', 'repair-advance', 'repair-register'))
    for name in ('server-url', 'workspace-id', 'project-id', 'agent-id', 'runtime-id'):
        parser.add_argument('--' + name, required=True)
    for name in ('round-id', 'current-issue', 'current-run', 'revision'):
        parser.add_argument('--' + name)
    parser.add_argument('--continue-repair', action='store_true',
                        help='仅用于 repair-advance：当前修复项尚未达到完整交付且非真实受阻、本轮须退出时，为当前修复项有界排入一个后继续跑（上限 3 次）')
    parser.add_argument('--bug-map-file',
                        help='仅用于 repair-register：JSON 文件路径，内容为 [{"candidateId":"...","issueId":"..."}]')
    args = parser.parse_args()
    scope = {key: getattr(args, key) for key in ('workspace_id', 'project_id', 'agent_id', 'runtime_id',
                                                'round_id', 'current_issue', 'current_run', 'revision')}
    try:
        if args.continue_repair and args.command != 'repair-advance':
            raise Error('--continue-repair 仅适用于 repair-advance')
        if args.bug_map_file and args.command != 'repair-register':
            raise Error('--bug-map-file 仅适用于 repair-register')
        if args.command == 'repair-register' and not args.bug_map_file:
            raise Error('repair-register 必须提供 --bug-map-file')
        # 同一 Runtime 上全部 worktree 共用；调用方不能指定另一个锁路径绕过互斥。
        ids = [args.workspace_id, args.project_id, args.agent_id] + ([args.round_id] if args.round_id else [])
        for value in ids:
            if re.fullmatch(r'[a-zA-Z0-9-]+', value) is None:
                raise Error('作用域 ID 格式无效')
        required = [key for key in scope if key != 'current_run' or args.command not in {'recover', 'repair-advance', 'repair-register'}]
        if args.command != 'release-repair' and not all(scope[key] for key in required):
            raise Error('必须提供轮次、当前任务与固定版本；plan/advance 还必须提供当前运行')
        root = Path.home() / '.config/moego/daily-bug-duty/dispatch' / args.workspace_id / args.agent_id
        native = Native(['multica', '--server-url', args.server_url, '--workspace-id', args.workspace_id],
                        args.project_id, args.agent_id)
        with locked(root / (args.project_id + '.lock')):
            if args.command == 'plan':
                result = plan(native.snapshot(round_id=scope['round_id']), **scope)
            elif args.command == 'repair-advance':
                result = repair_advance(native, Journal(root / (args.round_id + '.json')), scope,
                                        continue_repair=args.continue_repair)
            elif args.command == 'repair-register':
                bug_map = json.loads(Path(args.bug_map_file).read_text(encoding='utf-8'))
                result = repair_register(native, Journal(root / (args.round_id + '.json')), scope, bug_map)
            elif args.command in {'advance', 'recover'}:
                result = advance(native, Journal(root / (args.round_id + '.json')), scope,
                                 recovering=args.command == 'recover')
            else:
                result = release_repair(native, Journal(root / 'release-repair.json'), agent_id=args.agent_id,
                                        runtime_id=args.runtime_id, project_id=args.project_id)
        print(json.dumps({'protocolVersion': PROTOCOL_VERSION, **result}, ensure_ascii=False))
        return 1 if result['action'] == 'attention' else 0
    except (Error, OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f'调查调度未完成：{error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())

import { Activity, CalendarDays, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { operationLabel, recentEvents } from '../operations/model';
import { PanelActions } from '../components/ui';
import { useDirectory } from '../data/store';
import { enterpriseSetupPath } from '../access/identity';
import { systemAdmin } from '../rbac/authorization';

const history = [91, 99, 86, 128, 107, 132, 121, 114, 142, 108, 156, 183, 167, 192];
const latestDay = history.length - 1;
function exampleDay(index: number) {
  return index < 4 ? `11/${27 + index}` : `12/${String(index - 3).padStart(2, '0')}`;
}
export function Dashboard() {
  const { account, enterpriseMode, users, roles, applications, ops, can, canApi, catalog } = useDirectory();
  const activity = (can('audit.read') && canApi('audit.list')) ? recentEvents(ops).slice(0, 3) : [];
  const [range, setRange] = useState(7);
  const [selectedDay, selectDay] = useState(latestDay);
  const firstDay = history.length - range;
  const visibleDay = selectedDay < firstDay ? latestDay : selectedDay;
  const pending = users.filter(user => user.status === 'pending').length;
  const inactive = users.filter(user => user.status === 'disabled').length;
  const active = users.filter(user => user.status === 'active').length;
  const showUsers = can('users.read') && canApi('users.list');
  const showRoles = can('roles.read') && canApi('roles.list');
  const setupNeeded = !!account && systemAdmin(account.role) && !enterpriseMode;
  const metrics = [
    { visible: showUsers, label: '用户总数', value: users.length, detail: '当前工作空间' },
    { visible: showUsers, label: '正常账号', value: active, detail: '可登录工作空间' },
    { visible: showUsers, label: '待激活', value: pending, detail: '等待接受邀请' },
    { visible: showRoles, label: '现有角色', value: roles.length, detail: `覆盖 ${catalog.rules.filter(rule => rule.type !== 'directory').length} 项权限` },
  ].filter(metric => metric.visible);
  const tasks = [
    { visible: can('access.read') && canApi('access.list'), label: '待审批申请', detail: '核对员工开通申请', total: applications.filter(item => item.status === 'pending').length, link: '/access/review' },
    { visible: showUsers, label: '待激活账号', detail: '等待成员接受邀请', total: pending, link: '/users?status=pending' },
    { visible: showUsers, label: '已停用账号', detail: '当前无法登录的账号', total: inactive, link: '/users?status=disabled' },
    { visible: showRoles, label: '自定义角色', detail: '查看与复核角色配置', total: roles.filter(role => !role.system).length, link: '/roles' },
  ].filter(task => task.visible);

  return <>
    {metrics.length > 0 && <dl className="stats panel">
      {metrics.map(metric => <div className="stat" key={metric.label}>
        <dt>{metric.label}</dt><dd>{metric.value.toLocaleString('zh-CN')}</dd><small>{metric.detail}</small>
      </div>)}
    </dl>}

    <div className="dashboard-grid">
      <section className="panel chart" aria-labelledby="login-chart">
        <header className="panel-head">
          <div><h2 id="login-chart">登录活动</h2>
            <p role="status">示例数据 · {exampleDay(visibleDay)} 登录 {history[visibleDay]} 人</p></div>
          <PanelActions>
            <span className="legend"><i aria-hidden="true" />登录用户</span>
            <label className="select-control"><CalendarDays size={16} aria-hidden="true" />
              <span className="sr-only">登录活动时间范围</span>
              <select value={range} onChange={event => setRange(Number(event.target.value))}>
                <option value={7}>12 月 04 日 – 12 月 10 日</option>
                <option value={14}>11 月 27 日 – 12 月 10 日</option>
              </select>
            </label>
          </PanelActions>
        </header>
        <div className={`graph ${range > 7 ? 'dense-graph' : ''}`}>
          <div className="axis" aria-hidden="true">{[200, 150, 100, 50, 0].map(tick => <span key={tick}>{tick}</span>)}</div>
          <div className="plot">
            <div className="gridlines" aria-hidden="true">{[0, 1, 2, 3, 4].map(tick => <i key={tick} />)}</div>
            <ul className="bars" aria-label="每日登录人数（示例）">
              {history.slice(firstDay).map((count, i) => {
                const index = firstDay + i;
                const day = exampleDay(index);
                const selected = index === visibleDay;
                return <li className="bar-group" key={day}>
                  <button className="bar-slot" type="button" aria-label={`${day} 登录 ${count} 人`} aria-pressed={selected}
                    onClick={() => selectDay(index)}>
                    <span aria-hidden="true" className="bar" style={{ height: `${count / 2}%` }} />
                  </button>
                  <span aria-hidden="true">{day}</span>
                </li>;
              })}
            </ul>
          </div>
        </div>
      </section>
      {(tasks.length > 0 || setupNeeded) && <section className="panel tasks">
        <header className="panel-head"><div><h2>待处理事项</h2><p>按当前状态汇总</p></div></header>
        {setupNeeded && <Link className="task" to={enterpriseSetupPath}>
          <b>初始化企业登录</b><ChevronRight aria-hidden="true" size={15} />
        </Link>}
        {tasks.map(task => <Link key={task.label} to={task.link} className="task">
          <div><b>{task.label}</b><small>{task.detail}</small></div>
          <span className="count">{task.total}</span><ChevronRight aria-hidden="true" size={15} />
        </Link>)}
      </section>}
    </div>

    {(can('audit.read') && canApi('audit.list')) && <section className="panel activity">
      <header className="panel-head"><h2>最近活动</h2><Link to="/audit">查看审计记录</Link></header>
      {activity.length === 0 && <p className="dashboard-empty">暂无操作记录。保存用户或角色变更后可在这里查看。</p>}
      {activity.map(event => <div className="activity-row" key={event.requestId}>
        <span className="activity-icon"><Activity aria-hidden="true" size={15} /></span>
        <div><b>{operationLabel(event.operation)}</b><small>{users.find(user => user.id === event.actor)?.name ?? '企业访问'} · {event.outcome === 'success' ? '成功' : '未完成'}</small></div>
        <time className="date" dateTime={new Date(event.time).toISOString()}>{new Date(event.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>
      </div>)}
    </section>}
  </>;
}

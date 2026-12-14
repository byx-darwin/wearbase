import type { Directory } from '../data/model';
import { mockEnterpriseIdentity } from './identity';
import type { Application } from './model';

type Example = {
  name: string;
  department: string;
  reason: string;
  hoursAgo: number;
} & ({ status: 'pending' } | { status: 'approved' | 'rejected'; note: string });

const examples: readonly Example[] = [
  {
    name: '宋晨', department: '平台运营部', status: 'pending', hoursAgo: 1,
    reason: '负责应用运营，申请查看应用工作区的系统消息和发布记录。',
  },
  {
    name: '方宁', department: '研发部', status: 'pending', hoursAgo: 3,
    reason: '需要核对新版本的健康监测数据和应用配置。',
  },
  {
    name: '徐佳', department: '客户服务部', status: 'pending', hoursAgo: 5,
    reason: '需要只读权限，用于协助用户查询已发布的服务公告。',
  },
  {
    name: '沈禾', department: '信息安全部', status: 'pending', hoursAgo: 20,
    reason: '申请查阅审计记录，用于本周的权限复核。',
  },
  {
    name: '周妍', department: '质量保障部', status: 'approved', hoursAgo: 27,
    reason: '需要查看应用工作区，核对测试环境中的发布结果。',
    note: '已核对身份和部门，批准开通。该示例账号已归档。',
  },
  {
    name: '贺言', department: '项目交付部', status: 'rejected', hoursAgo: 33,
    reason: '申请系统管理权限，用于查看设备交付进度。',
    note: '请补充所需应用及具体操作范围后重新提交。',
  },
];

const hour = 60 * 60 * 1000;

export function seedApprovalExamples(data: Directory, now = Date.now()) {
  const provider = data.enterpriseMode;
  if (!provider || data.approvalExamplesInitialized) return;
  data.approvalExamplesInitialized = true;
  if (data.applications.length) return;

  data.applications = examples.map((example, index): Application => {
    const number = String(index + 1).padStart(3, '0');
    const subject = 'approval-example-' + number;
    const submittedAt = now - example.hoursAgo * hour;
    return {
      id: 'AP-DEMO-' + number,
      subject,
      identity: mockEnterpriseIdentity(provider, subject),
      name: example.name,
      department: example.department,
      reason: example.reason,
      status: example.status,
      submittedAt,
      example: true,
      ...(example.status === 'pending'
        ? { version: 1 }
        : { version: 2, reviewedAt: submittedAt + hour, note: example.note }),
    };
  });
}

// 仅定位原文。制度列举的案例和案例提到的制度各自需要引文，不自动建立反向关系。
export const domainRelations: Record<string,{from:string; to:string; label:string}> = {
  casePolicy: {from:'脱敏案例',to:'制度',label:'参考制度'},
  caseExample: {from:'制度',to:'脱敏案例',label:'参考脱敏案例'},
  disputeFocus: {from:'脱敏案例',to:'争议焦点',label:'争议焦点'},
  verifyFact: {from:'制度',to:'待核事实',label:'需核查事实'},
  retainEvidence: {from:'制度',to:'留存证据',label:'需留存证据'},
  attendanceRecord: {from:'制度',to:'考勤记录',label:'核对考勤记录'},
  contractTerm: {from:'制度',to:'合同期限',label:'核对合同期限'},
}

// “案例”“考勤”“续签”常在事项名里出现，单独出现时不据此猜测用户要查的关系。
export const domainIntent: Record<string,RegExp> = {
  casePolicy: /参考(了?什么|的)?(制度|规定|政策|办法)|依据|根据|参照|关联制度|哪[项个份些种条部]?(制度|规定|政策|办法)/,
  caseExample: /(参考|相关|类似|有无|有没有|哪[些个类份]|什么)的?(脱敏|匿名)?案例|案例(有哪些|可供参考|可参考)/,
  disputeFocus: /争议焦点|争议点|争议在(哪|什么)|分歧(点|在哪)|争议的?核心|争论的?焦点/,
  verifyFact: /待核(查|实)?事实|(核查|核实|核对|复核|查清|查明)(哪些|什么|的)?(关键)?事实|事实(需要|待|要)?(核查|核实)|(核查|核实)什么$/,
  retainEvidence: /留证|留存证据|(留存|保存|保留|收集|固定)(哪些|什么|的)?(原始)?证据|证据(清单|留存|有哪些)|哪些证据/,
  attendanceRecord: /(考勤|打卡|排班|补卡|请假)(原始)?记录|考勤.{0,16}(哪些|什么)(原始)?记录|考勤明细/,
  contractTerm: /合同(期限|有效期|起止|到期)|续签期限|合同.{0,8}(何时|什么时候)到期|期限条款/,
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import * as serverRuntime from 'svelte/internal/server';

function component(source, dependencies = {}) {
  const exports={};
  const output=ts.transpileModule(compile(source,{generate:'server'}).js.code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  new Function('require','exports',output)(name=>{if(name==='svelte/internal/server')return serverRuntime;assert.ok(name in dependencies,'Unexpected employee component dependency: '+name);return dependencies[name];},exports);
  return exports;
}
const empty={__esModule:true,default(){}};
const screen=component(readFileSync('src/routes/admin/users/[id]/+page.svelte','utf8'),{
  '#lib/components/ui/Layout.svelte':component('<slot />'),
  '#lib/components/ui/PageHeader.svelte':empty,'#lib/components/ui/ManagerSectionNav.svelte':empty,
  '#lib/components/ui/OnboardingFormPreview.svelte':empty,'#lib/components/ui/HrPacketRecord.svelte':empty,
  '#lib/features/appFeatures.ts':{isAppFeatureReleased:()=>true},
  '#lib/auth/roles.ts':{businessRoleLabel:role=>role,businessCapabilityOptions:[]},
  '$app/forms':{applyAction(){},enhance(){}},'$app/navigation':{goto(){},invalidateAll(){}},'#lib/client/toasts.ts':{pushToast(){}}
});
const data={
  activeSection:'employment',employee:{id:'employee',display_name:'Test Employee',email:'test@example.invalid',role:'staff',is_active:1,approved_departments:['Kitchen','Service'],effective_capabilities:[]},
  employment:{employment_status:'active',employment_type:'employee',job_title:'',primary_schedule_department:'',manager_user_id:null,pay_type:'',hire_date:'',start_date:''},
  onboarding:{items:[],package:null},managerOptions:[],departments:['Kitchen','Service'],
  roleDefinitions:[{id:'kitchen-role',department:'Kitchen',roleName:'Cook'},{id:'service-role',department:'Service',roleName:'Server'}],
  canManageScheduleAssignments:true,canManageAllScheduleDepartments:false,manageableScheduleDepartments:['Kitchen'],scheduleRoleDepartments:['Kitchen'],
  scheduleRoleAccess:{restrictToSelected:true,roleDefinitionIds:['kitchen-role','service-role']}
};
const html=overrides=>render(screen.default,{props:{data:{...data,...overrides}}}).body;
let result=html({});assert.match(result,/name="role_ids" value="kitchen-role"/);assert.doesNotMatch(result,/name="role_ids" value="service-role"/);
assert.doesNotMatch(result,/<select name="restrict_to_selected"/);assert.match(result,/name="restrict_to_selected" value="1"/);assert.match(result,/Save Schedule Roles/);
result=html({scheduleRoleAccess:{restrictToSelected:false,roleDefinitionIds:[]}});assert.match(result,/A full-access manager can change role availability/);assert.doesNotMatch(result,/action="\?\/save_schedule_roles"/);
result=html({scheduleRoleDepartments:[]});assert.match(result,/No assigned departments within your schedule access/);assert.doesNotMatch(result,/action="\?\/save_schedule_roles"/);
result=html({canManageAllScheduleDepartments:true,manageableScheduleDepartments:['Kitchen','Service'],scheduleRoleDepartments:['Kitchen','Service']});
assert.match(result,/<select name="restrict_to_selected"/);assert.match(result,/name="role_ids" value="kitchen-role"/);assert.match(result,/name="role_ids" value="service-role"/);
result=html({canManageScheduleAssignments:false});assert.doesNotMatch(result,/action="\?\/save_schedule_roles"/);
result=html({canManagePeople:true});assert.match(result,/<option value="Service"/,'Primary department choices remain unchanged for employment editing');
console.log('PASS employee scheduling editor renders the correct scoped and full-access controls');